import type { Store } from "./store.ts";
import type { Message, Attachment } from "./types.ts";
import { deliveryMode } from "./delivery.ts";
import { CommandRejectedError, tryAttachmentOrBusyRejection } from "./command-errors.ts";
export function ownerInput(data: any) {
  const bad = () =>
    new CommandRejectedError(
      "INVALID_INPUT",
      "Invalid message fields: string ID, text, and attachment ID list are required",
      400,
    );
  if (
    !data ||
    typeof data !== "object" ||
    Array.isArray(data) ||
    typeof data.id !== "string" ||
    !/^[\w-]{8,100}$/.test(data.id)
  )
    throw bad();
  if (data.text !== undefined && typeof data.text !== "string") throw bad();
  if (
    data.attachments !== undefined &&
    (!Array.isArray(data.attachments) ||
      data.attachments.some((v: unknown) => typeof v !== "string" || !v))
  )
    throw bad();
  if (
    data.expectedTurnId !== undefined &&
    (typeof data.expectedTurnId !== "string" || !data.expectedTurnId.trim())
  )
    throw bad();
  if (data.overrideIncomingWork !== undefined) {
    const ov = data.overrideIncomingWork;
    if (
      !ov ||
      typeof ov !== "object" ||
      Array.isArray(ov) ||
      Object.keys(ov).some((k) => !["workId", "action", "expectedUpdatedAt"].includes(k)) ||
      typeof ov.workId !== "string" ||
      !ov.workId.trim() ||
      ov.action !== "cancel_and_send" ||
      (ov.expectedUpdatedAt !== undefined &&
        (typeof ov.expectedUpdatedAt !== "number" || !Number.isSafeInteger(ov.expectedUpdatedAt)))
    ) {
      throw bad();
    }
  }
  deliveryMode(data.mode);
  return {
    ...data,
    text: data.text ?? "",
    attachments: data.attachments ?? [],
  };
}
export async function steerMessage(
  store: Store,
  chat: string,
  data: any,
  steer: (m: Message, files: Attachment[], turn: string) => Promise<string>,
  onAccepted?: (m: Message) => void,
) {
  data = ownerInput(data);
  const existingPrior = store.message(data.id);
  if (!data.expectedTurnId && !(existingPrior?.status === "cancelled" && existingPrior.steerRefusalError))
    throw new CommandRejectedError("INVALID_INPUT", "Current turn ID is required", 400);
  let accepted: ReturnType<Store["enqueue"]>;
  try {
    accepted = store.enqueue(chat, data.id, data.text, data.attachments, {
      deliveryMode: "immediate",
    });
  } catch (err) {
    const rejected = tryAttachmentOrBusyRejection(err);
    if (rejected) throw rejected;
    throw err;
  }
  if (accepted.duplicate) {
    if (accepted.message.status === "cancelled") {
      throw new CommandRejectedError(
        "STEER_UNAVAILABLE",
        accepted.message.steerRefusalError || "Steer rejected before sending",
        409,
      );
    }
    return { message: accepted.message, duplicate: true };
  }
  const message = store.patchMessage(data.id, {
    status: "steering",
    nativeTurnId: data.expectedTurnId,
  });
  try {
    const turn = await steer(
      message,
      message.attachments.map((id) => store.attachment(id)),
      data.expectedTurnId,
    );
    if (turn !== data.expectedTurnId)
      throw Error("Engine confirmed a different turn");
    // A fast native completion may arrive before the RPC acknowledgement (R4-P1-01).
    // Promote to steered_completed ONLY once delivery is proven (here by matching turn ACK).
    const currentAfterAck = store.message(message.id);
    if (currentAfterAck?.status === "steering") {
      store.patchMessage(message.id, {
        status: currentAfterAck.steerTurnFinished ? "steered_completed" : "steered",
      });
    }
    onAccepted?.(store.message(message.id) ?? message);
  } catch (e: any) {
    if (e?.notAccepted === true || e?.notSent === true || e?.lanNotSent === true) {
      const currentStatus = store.message(message.id)?.status;
      if (currentStatus === "steering" || currentStatus === "steered_completed") {
        store.patchMessage(message.id, {
          status: "cancelled",
          steerRefusalError: typeof e?.message === "string" && e.message ? e.message : "Steer rejected before sending",
        });
      }
      throw Object.assign(e, {
        status: typeof e.status === "number" ? e.status : 409,
        notAccepted: true,
      });
    }
    if (store.message(message.id)?.status === "steering") {
      store.patchMessage(message.id, { status: "steer_uncertain" });
      store.event(chat, "error", "Steer requires reconciliation", {
        messageId: message.id,
        message: e.message,
      });
    }
    onAccepted?.(store.message(message.id) ?? message);
  }
  return { message: store.message(message.id), duplicate: false };
}

export function publicMessage(text: string) {
  // A resumed RUN may prepend its bootstrap to the owner's actual message.
  text = text.replace(/^[\s\S]*?\[AgentWorkspace message_id=[^\]]+\]\r?\n/, "");
  if (
    /^<(environment_context|permissions instructions|system-reminder)>/.test(
      text,
    )
  )
    return "";
  if (text.includes("RUN_KIT_LAUNCH:") && text.length > 1000) return "";
  return text;
}

type TranscriptBlock = {
  type: string;
  text?: string;
  image_url?: string;
  source?: { type: string; media_type?: string; data?: string };
};

type TranscriptRow = {
  type: string;
  timestamp?: string;
  payload?: { type: string; role: string; phase?: string; content?: TranscriptBlock[] };
  message?: { content?: string | TranscriptBlock[] };
};

export function transcriptMessage(input: unknown, includeImages = false) {
  const row = input as TranscriptRow;
  let role = "",
    text = "",
    phase = "";
  if (row.type === "response_item" && row.payload?.type === "message") {
    role = row.payload.role;
    phase = row.payload.phase || "";
    text = (row.payload.content || [])
      .filter((x) =>
        ["input_text", "output_text", "text"].includes(x.type),
      )
      .map((x) => x.text || "")
      .join("\n");
  } else if (["assistant", "user"].includes(row.type) && row.message) {
    role = row.type;
    const content = row.message.content;
    text =
      typeof content === "string"
        ? content
        : (content || [])
            .filter((x) => x.type === "text")
            .map((x) => x.text)
            .join("\n");
    if (
      Array.isArray(content) &&
      content.some((x) => x.type === "tool_use")
    )
      phase = "commentary";
  }
  const originalText = text;
  text = publicMessage(text);
  const images: string[] = [];
  if (includeImages && (!originalText || text)) {
    const content = row.payload?.content || row.message?.content;
    for (const block of Array.isArray(content) ? content : []) {
      const src =
        block.type === "input_image"
          ? block.image_url
          : block.type === "image" && block.source?.type === "base64"
            ? "data:" + block.source.media_type + ";base64," + block.source.data
            : "";
      if (
        typeof src === "string" &&
        /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=\r\n]+$/.test(src) &&
        src.length <= 4 * 1024 * 1024 &&
        images.length < 16
      )
        images.push(src);
    }
  }
  return ["user", "assistant"].includes(role) && (text || images.length)
    ? { role, text, phase, createdAt: row.timestamp || "", ...(includeImages ? { images } : {}) }
    : null;
}

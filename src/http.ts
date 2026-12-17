import {diagnosticMeasure,diagnosticEvent} from './stall-diagnostics.ts';
import {publicTurnReplacer} from './turn-provenance.ts';
import type { IncomingMessage, ServerResponse } from "node:http";
import {createHash} from 'node:crypto';
import {acceptedEncoding,encodeBuffer,identityAllowed,varyEncoding} from './http-encoding.ts';
import {assertJsonBodyContentType} from './http-security.ts';
import {
  commandRejectedBody,
  isCommandRejectedError,
  isSqliteBusyError,
  isUncertainDeliveryError,
  sanitizeWireErrorDescriptor,
} from './command-errors.ts';
import {ProjectFolderError} from './project-folders.ts';
import {readOwnDataDescriptor} from './server-i18n-schema.ts';
export async function body(
  req: IncomingMessage,
  limit = 1024 * 1024,
): Promise<any> {
  assertJsonBodyContentType(req);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > limit)
      throw Object.assign(new Error("Request entity too large"), { status: 413 });
    chunks.push(part);
  }
  let value: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.concat(chunks),
    );
    value = text ? JSON.parse(text) : {};
  } catch {
    throw Object.assign(Error("Invalid JSON or UTF-8 encoding"), {
      status: 400,
    });
  }
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw Object.assign(Error("Request body must be a JSON object"), {
      status: 400,
    });
  return value;
}
export function json(res: ServerResponse, status: number, value: unknown, validator?:string) {
  if(res.destroyed||res.writableEnded)return;
  const explicitCacheControl = String((typeof res.getHeader === 'function' ? res.getHeader('Cache-Control') : '') || '').trim();
  const noStore = /\bno-store\b/i.test(explicitCacheControl);
  const negotiable=res.req?.method==='GET' && status>=200 && status<300;
  const accept=res.req?.headers['accept-encoding'],identity=identityAllowed(accept);
  const managerEpoch = String((typeof res.getHeader === 'function' ? res.getHeader('X-Manager-Epoch') : '') || '').trim();
  const conditional=res.req?.headers['if-none-match'];
  const tagMatches=(tagValue:string)=>(Array.isArray(conditional)?conditional.join(','):conditional||'')
    .split(',').some(tag=>tag.trim()==='*'||tag.trim().replace(/^W\//,'')===tagValue.replace(/^W\//,''));
  // Fast-path HTTP 304 when caller supplies a precomputed validator, skipping JSON.stringify & compression.
  if(negotiable && !noStore && validator && tagMatches(validator) && (identity || acceptedEncoding(accept))) {
    const headers304:Record<string,string>={ETag:validator,'Cache-Control':'private, no-cache',Vary:varyEncoding(res.getHeader('Vary'))};
    if(managerEpoch)headers304['X-Manager-Epoch']=managerEpoch;
    res.writeHead(304,headers304);res.end();return;
  }
  const bytes=diagnosticMeasure('response.json_encode',()=>Buffer.from(JSON.stringify(value,publicTurnReplacer)??''));
  const eligible=negotiable && ![204,205].includes(status) && (bytes.length>1024||!identity);
  const encoding=eligible?acceptedEncoding(accept):null;
  // The validator describes decoded JSON + current manager epoch; weak comparison is valid across gzip/br.
  const etag=negotiable && !noStore?(validator || `W/"${createHash('sha256').update(managerEpoch ? managerEpoch + ':' : '').update(bytes).digest('base64url')}"`):null;
  const matches=etag ? tagMatches(etag) : false;
  const unacceptable=()=>{
    if(res.destroyed||res.writableEnded||res.headersSent)return;
    res.writeHead(406,{'Cache-Control':'no-store','Content-Length':0,Vary:varyEncoding(res.getHeader('Vary'))});res.end();
  };
  const send=(payload:Buffer,coding:typeof encoding)=>{
    if(res.destroyed||res.writableEnded||res.headersSent)return;
    const headers:Record<string,string|number>={
      'Content-Type':'application/json; charset=utf-8','Cache-Control':noStore?'no-store':(etag?'private, no-cache':'no-store'),'Content-Length':payload.length,
    };
    if(managerEpoch)headers['X-Manager-Epoch']=managerEpoch;
    if(etag){headers.ETag=etag;headers['X-JSON-Bytes']=bytes.length;}
    if(negotiable)headers.Vary=varyEncoding(res.getHeader('Vary'));
    if(coding)headers['Content-Encoding']=coding;
    diagnosticEvent('response.headers',{status,bytes:payload.length});
    res.writeHead(status,headers);res.end(payload);
  };
  if(eligible&&!encoding&&!identity){unacceptable();return;}
  if(matches){
    const headers304:Record<string,string>={ETag:etag!,'Cache-Control':'private, no-cache',Vary:varyEncoding(res.getHeader('Vary'))};
    if(managerEpoch)headers304['X-Manager-Epoch']=managerEpoch;
    res.writeHead(304,headers304);res.end();return;
  }
  if(encoding)void diagnosticMeasure('response.compress',()=>encodeBuffer(bytes,encoding),{bytes:bytes.length}).then(payload=>send(payload,encoding),()=>identity?send(bytes,null):unacceptable());
  else send(bytes,null);
}

/** Compute a weak ETag bound to X-Manager-Epoch for payloads with volatile observation clocks. */
export function semanticEtag(res: ServerResponse, value: unknown): string {
  const managerEpoch = String((typeof res.getHeader === 'function' ? res.getHeader('X-Manager-Epoch') : '') || '').trim();
  const payload = JSON.stringify(value, publicTurnReplacer) ?? '';
  return `W/"${createHash('sha256').update(managerEpoch ? managerEpoch + ':' : '').update(payload).digest('base64url')}"`;
}

/** A complete read revision can answer unchanged GETs before SQL/JSON work. */
export function revisionJson(res:ServerResponse,revision:unknown,read:()=>unknown) {
  const managerEpoch = String((typeof res.getHeader === 'function' ? res.getHeader('X-Manager-Epoch') : '') || '').trim();
  const etag=`W/"${createHash('sha256').update(JSON.stringify(managerEpoch ? [managerEpoch, revision] : revision)).digest('base64url')}"`;
  const conditional=res.req?.headers['if-none-match'];
  const matches=(Array.isArray(conditional)?conditional.join(','):conditional||'').split(',')
    .some(tag=>tag.trim()==='*'||tag.trim().replace(/^W\//,'')===etag.replace(/^W\//,''));
  const accept=res.req?.headers['accept-encoding'];
  if(matches && (identityAllowed(accept)||acceptedEncoding(accept))) {
    const headers304:Record<string,string>={ETag:etag,'Cache-Control':'private, no-cache',Vary:varyEncoding(res.getHeader('Vary'))};
    if(managerEpoch)headers304['X-Manager-Epoch']=managerEpoch;
    res.writeHead(304,headers304);res.end();return;
  }
  json(res,200,read(),etag);
}
export function failure(res: ServerResponse, error: any) {
  if (res.destroyed || res.writableEnded) return;
  const obj = error && typeof error === "object" ? (error as object) : null;
  const ownStatus = obj ? readOwnDataDescriptor(obj, "status")?.value : undefined;
  const ownCode = obj ? readOwnDataDescriptor(obj, "code")?.value : undefined;
  const ownMessage = obj ? readOwnDataDescriptor(obj, "message", obj instanceof Error)?.value : undefined;
  const ownNotAccepted = obj ? readOwnDataDescriptor(obj, "notAccepted")?.value : undefined;
  const ownUncertain = obj ? readOwnDataDescriptor(obj, "uncertain")?.value : undefined;
  const ownOutcome = obj ? readOwnDataDescriptor(obj, "outcome")?.value : undefined;
  const ownAttachmentId = obj ? readOwnDataDescriptor(obj, "attachmentId")?.value : undefined;
  const ownBlockingWorkId = obj ? readOwnDataDescriptor(obj, "blockingWorkId")?.value : undefined;
  const ownRetryable = obj ? readOwnDataDescriptor(obj, "retryable")?.value : undefined;
  const isBusy = isSqliteBusyError(error);
  const status =
    typeof ownStatus === "number" &&
    Number.isInteger(ownStatus) &&
    ownStatus >= 400 &&
    ownStatus <= 599
      ? ownStatus
      : isBusy
        ? 503
        : 400;
  const message =
    typeof ownMessage === "string" && ownMessage
      ? ownMessage
      : typeof error === "string" && error
        ? error
        : "Request failed";
  const explicitCode =
    typeof ownStatus === "number" &&
    Number.isInteger(ownStatus) &&
    typeof ownCode === "string" &&
    /^[A-Z][A-Z0-9_]{2,63}$/.test(ownCode)
      ? ownCode
      : undefined;
  const code = explicitCode || (isBusy ? "SQLITE_BUSY" : undefined);
  const uncertain = ownUncertain === true;
  const outcome =
    ownOutcome === "unknown" || ownOutcome === "unavailable" || ownOutcome === "rejected"
      ? ownOutcome
      : undefined;
  const isUnknownOutcome = uncertain || outcome === "unknown";
  // F1: Never emit `notAccepted: true` alongside an uncertain/unknown outcome, nor ship a definite refusal key on unknown outcome.
  const notAccepted = !isUnknownOutcome && ownNotAccepted === true;
  const retryable = !isUnknownOutcome && (ownRetryable === true || isBusy);
  const attachmentId = typeof ownAttachmentId === "string" && ownAttachmentId ? ownAttachmentId : undefined;
  const blockingWorkId = typeof ownBlockingWorkId === "string" && ownBlockingWorkId ? ownBlockingWorkId : undefined;
  const rawWire = sanitizeWireErrorDescriptor(error);
  const wire =
    isUnknownOutcome &&
    rawWire.errorKey &&
    rawWire.errorKey !== "control.ANSWER_DELIVERY_UNKNOWN" &&
    rawWire.errorKey !== "proxy.writeUnknown"
      ? {}
      : rawWire;
  if (!res.headersSent) {
    json(res, status, {
      error: message,
      ...(notAccepted ? { notAccepted: true } : {}),
      ...(uncertain ? { uncertain: true } : {}),
      ...(outcome ? { outcome } : {}),
      ...(code ? { code } : {}),
      ...(attachmentId ? { attachmentId } : {}),
      ...(blockingWorkId ? { blockingWorkId } : {}),
      ...(retryable ? { retryable: true } : {}),
      ...(wire.errorKey ? { errorKey: wire.errorKey, errorParams: wire.errorParams } : {}),
    });
  } else res.end();
}

/**
 * Single HTTP error dispatcher for manager routes (F1/F2):
 * - Preserves dedicated domain envelopes (`ProjectFolderError`, `NATIVE_BRANCH_CONFLICT`,
 *   `ANSWER_DELIVERY_UNKNOWN`, `ARCHIVE_UNAVAILABLE`/`ARCHIVE_INTEGRITY_FAILED`).
 * - Checks own `uncertain` / `outcome === 'unknown'` data descriptors BEFORE `commandRejectedBody`
 *   so delivery uncertainty is never downgraded into a confirmed `notAccepted: true` refusal.
 */
export function writeManagerRouteError(res: ServerResponse, e: unknown): void {
  if (res.destroyed || res.writableEnded) return;
  if (e instanceof ProjectFolderError) {
    json(res, e.status, { ok: false, error: e.message, code: e.code });
    return;
  }
  const obj = e && typeof e === "object" ? (e as object) : null;
  const ownCode = obj ? readOwnDataDescriptor(obj, "code")?.value : undefined;
  const ownMessage = obj ? readOwnDataDescriptor(obj, "message", obj instanceof Error)?.value : undefined;
  const ownStatus = obj ? readOwnDataDescriptor(obj, "status")?.value : undefined;
  const ownNotAccepted = obj ? readOwnDataDescriptor(obj, "notAccepted")?.value : undefined;
  const message = typeof ownMessage === "string" ? ownMessage : String(e);
  if (ownCode === "NATIVE_BRANCH_CONFLICT") {
    const continuation = obj ? readOwnDataDescriptor(obj, "continuation")?.value : undefined;
    const continuations = obj ? readOwnDataDescriptor(obj, "continuations")?.value : undefined;
    json(res, 409, {
      error: message,
      code: "NATIVE_BRANCH_CONFLICT",
      continuation: continuation || null,
      continuations: Array.isArray(continuations) ? continuations : [],
    });
    return;
  }
  if (ownCode === "ANSWER_DELIVERY_UNKNOWN") {
    const ownOutcome = obj ? readOwnDataDescriptor(obj, "outcome")?.value : undefined;
    json(res, 409, {
      error: message,
      code: "ANSWER_DELIVERY_UNKNOWN",
      uncertain: true,
      ...(ownOutcome === "unknown" ? { outcome: "unknown" } : {}),
      errorKey: "control.ANSWER_DELIVERY_UNKNOWN",
      errorParams: {},
    });
    return;
  }
  if (isUncertainDeliveryError(e)) {
    failure(res, e);
    return;
  }
  if (isCommandRejectedError(e) || ownNotAccepted === true) {
    const status =
      typeof ownStatus === "number" &&
      Number.isInteger(ownStatus) &&
      ownStatus >= 400 &&
      ownStatus <= 599
        ? ownStatus
        : 409;
    json(res, status, commandRejectedBody(e));
    return;
  }
  if (ownCode === "ARCHIVE_UNAVAILABLE" || ownCode === "ARCHIVE_INTEGRITY_FAILED") {
    const status =
      typeof ownStatus === "number" &&
      Number.isInteger(ownStatus) &&
      ownStatus >= 400 &&
      ownStatus <= 599
        ? ownStatus
        : 503;
    json(res, status, {
      error: message,
      code: ownCode,
      archived: true,
      readOnly: true,
      available: false,
      verified: false,
    });
    return;
  }
  failure(res, e);
}

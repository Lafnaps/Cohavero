export type ProgressPrefetch = {
  chatId: string;
  // Rejections are observed immediately, including when navigation is cancelled
  // before ChatProgress mounts. Each selection owns a fresh object/promise.
  result: Promise<{data: any; error?: never} | {data?: never; error: unknown}>;
  cancel: () => void;
};

export function prefetchProgress(chatId: string,
  api: (url: string, init?: RequestInit) => Promise<any>): ProgressPrefetch {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  const result = Promise.resolve().then(() => api(
    `/conversations/${chatId}/progress`, {signal:controller.signal},
  )).then(data => ({data}), error => ({error})).finally(() => clearTimeout(timeout));
  return {chatId, result, cancel: () => {controller.abort(); clearTimeout(timeout);}};
}

/**
 * 有界并发映射。
 *
 * 渲染进程里很多「对一组路径/文件并发调用 IPC」的循环直接 `Promise.all(items.map(fn))`：
 * 条目一多就会同时打出几十个 IPC 请求，把主进程/worker 的队列压满，也让单个请求更容易超时。
 * 这个工具在保持结果顺序不变的前提下，把在途任务限制在 `limit` 个。
 */
export async function mapWithConcurrency<T, R>(
    items: readonly T[],
    limit: number,
    mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
    if (items.length === 0) return [];
    const effectiveLimit = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
    const results = new Array<R>(items.length);
    let nextIndex = 0;

    const worker = async (): Promise<void> => {
        for (;;) {
            const index = nextIndex;
            nextIndex += 1;
            if (index >= items.length) return;
            results[index] = await mapper(items[index], index);
        }
    };

    await Promise.all(Array.from({ length: effectiveLimit }, () => worker()));
    return results;
}
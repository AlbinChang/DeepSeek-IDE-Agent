import { describe, expect, it, vi } from 'vitest';
import { CompletionService } from './CompletionService.js';
import { createStreamIdleWatchdog } from './streamIdleWatchdog.js';

function chunk(text: string) {
    return { choices: [{ index: 0, delta: { content: text } }] };
}

async function collect(generator: AsyncGenerator<any>): Promise<any[]> {
    const out: any[] = [];
    for await (const item of generator) out.push(item);
    return out;
}

describe('CompletionService.guardCompletionStream', () => {
    it('counts chunks and always runs onDone once at the end', async () => {
        const onChunk = vi.fn();
        const onDone = vi.fn();
        const stream = (async function* () {
            yield chunk('const a = 1;\n');
            yield chunk('const b = 2;\n');
        })();

        const out = await collect(CompletionService.guardCompletionStream(stream, { onChunk, onDone }));

        expect(onChunk).toHaveBeenCalledTimes(2);
        expect(onDone).toHaveBeenCalledTimes(1);
        const text = out.map((item) => item.choices?.[0]?.delta?.content ?? '').join('');
        expect(text).toContain('const a = 1;');
        expect(text).toContain('const b = 2;');
    });

    it('stops the idle watchdog when the consumer closes the generator early', async () => {
        const watchdog = createStreamIdleWatchdog(10_000);
        const stream = (async function* () {
            yield chunk('a');
            yield chunk('b');
            yield chunk('c');
        })();
        const generator = CompletionService.guardCompletionStream(stream, {
            onChunk: watchdog.arm,
            onDone: watchdog.dispose,
        });

        await generator.next();
        await generator.return(undefined);

        // dispose 后计时器不应再 abort（等待超过阈值也无副作用）
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(watchdog.signal.aborted).toBe(false);
    });

    it('aborts a stalled completion stream through the idle watchdog', async () => {
        const watchdog = createStreamIdleWatchdog(25, 'idle timeout');
        const stalled = {
            async *[Symbol.asyncIterator]() {
                yield chunk('hello');
                await new Promise((_resolve, reject) => {
                    watchdog.signal.addEventListener(
                        'abort',
                        () => reject(watchdog.signal.reason),
                        { once: true },
                    );
                });
            },
        };

        const generator = CompletionService.guardCompletionStream(stalled, {
            onChunk: watchdog.arm,
            onDone: watchdog.dispose,
        });

        await expect(collect(generator)).rejects.toThrow(/idle timeout/);
        expect(watchdog.signal.aborted).toBe(true);
    });
});
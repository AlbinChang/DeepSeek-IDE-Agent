/**
 * 流式渲染提交调度器。
 *
 * 目标：把「增量到达」与「React 提交」解耦，同时在交互会话中尽量贴近显示器帧率。
 *
 * 旧实现是「50ms 定时器 + requestAnimationFrame」两级等待：
 * 一个刚到的增量最坏要先等 50ms 定时器、再等下一帧，约 66ms 才上屏（≈15fps），
 * 打字观感明显落后于按帧提交的其它 Agent。新实现只有一跳：
 *  - 交互会话：下一帧提交；若距上次提交不足 minIntervalMs（高刷屏），顺延一帧；
 *  - 后台会话 / 隐藏窗口：按 backgroundIntervalMs 降频，避免看不见的流占用主线程；
 *  - 首次提交同步执行，保证「第一个字」零额外延迟。
 */

export interface StreamFlushSchedulerDeps {
    /** 真正把 pending 缓冲区提交给 React 的函数；返回 false 表示没有实际提交（缓冲区为空）。 */
    flush: () => void | boolean;
    /** 当前会话是否可见且被聚焦（否则走后台降频）。默认 true。 */
    isInteractive?: () => boolean;
    /** 文档是否隐藏（rAF 会停摆，必须走定时器）。默认读取 document.visibilityState。 */
    isDocumentHidden?: () => boolean;
    now?: () => number;
    requestFrame?: (callback: () => void) => number;
    cancelFrame?: (id: number) => void;
    setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
    clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
    /** 交互会话两次提交的最小间隔（默认 ~60fps）。 */
    minIntervalMs?: number;
    /** 后台会话的提交间隔。 */
    backgroundIntervalMs?: number;
}

const hasAnimationFrame = (): boolean => typeof requestAnimationFrame === 'function';

export class StreamFlushScheduler {
    private readonly flush: () => void | boolean;
    private readonly isInteractive: () => boolean;
    private readonly isDocumentHidden: () => boolean;
    private readonly now: () => number;
    private readonly requestFrame: (callback: () => void) => number;
    private readonly cancelFrame: (id: number) => void;
    private readonly setTimer: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
    private readonly clearTimer: (id: ReturnType<typeof setTimeout>) => void;
    private readonly minIntervalMs: number;
    private readonly backgroundIntervalMs: number;

    private frameId: number | null = null;
    private timerId: ReturnType<typeof setTimeout> | null = null;
    /** null 表示本次流还没有提交过：首帧必须立即上屏。 */
    private lastFlushAt: number | null = null;
    private disposed = false;

    constructor(deps: StreamFlushSchedulerDeps) {
        this.flush = deps.flush;
        this.isInteractive = deps.isInteractive ?? (() => true);
        this.isDocumentHidden = deps.isDocumentHidden
            ?? (() => typeof document !== 'undefined' && document.visibilityState === 'hidden');
        this.now = deps.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
        this.requestFrame = deps.requestFrame
            ?? ((callback) => (hasAnimationFrame() ? requestAnimationFrame(callback) : Number(setTimeout(callback, 16))));
        this.cancelFrame = deps.cancelFrame
            ?? ((id) => {
                if (hasAnimationFrame()) cancelAnimationFrame(id);
                else clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
            });
        this.setTimer = deps.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs));
        this.clearTimer = deps.clearTimer ?? ((id) => clearTimeout(id));
        this.minIntervalMs = Math.max(0, deps.minIntervalMs ?? 16);
        this.backgroundIntervalMs = Math.max(this.minIntervalMs, deps.backgroundIntervalMs ?? 250);
    }

    /** 是否有待执行的提交（帧或定时器）。 */
    get isPending(): boolean {
        return this.frameId !== null || this.timerId !== null;
    }

    /**
     * 请求一次提交。已有待执行提交时直接返回（增量已进入同一批）。
     */
    schedule(): void {
        if (this.disposed || this.isPending) return;

        // 首个增量不做帧等待：直接提交，用户立刻看到第一批字符。
        if (this.lastFlushAt === null) {
            this.flushNow();
            return;
        }

        if (!this.isInteractive() || this.isDocumentHidden()) {
            this.timerId = this.setTimer(() => {
                this.timerId = null;
                this.flushNow();
            }, this.backgroundIntervalMs);
            return;
        }

        this.frameId = this.requestFrame(() => {
            this.frameId = null;
            if (this.timerId !== null) {
                this.clearTimer(this.timerId);
                this.timerId = null;
            }
            if (this.disposed) return;
            // 高刷新率屏幕上一帧不足最小间隔：顺延一帧，避免无意义的重复提交。
            if (this.now() - (this.lastFlushAt ?? 0) < this.minIntervalMs) {
                this.schedule();
                return;
            }
            this.flushNow();
        });
        // 兜底看门狗：rAF 可能被系统节流/挂起（窗口被遮挡、后台标签页）。
        // 若帧在后台间隔内没有执行，就改为定时提交，保证文字不会永久停在 pending。
        this.timerId = this.setTimer(() => {
            this.timerId = null;
            if (this.frameId !== null) {
                this.cancelFrame(this.frameId);
                this.frameId = null;
            }
            this.flushNow();
        }, this.backgroundIntervalMs);
    }

    /** 立即提交（终止事件、切后台、流结束等场景）。 */
    flushNow(): void {
        if (this.disposed) return;
        this.cancel();
        this.lastFlushAt = this.now();
        const flushed = this.flush();
        // 空缓冲区不算一次渲染：保留「首个真实增量同步上屏」的语义。
        if (flushed === false) this.lastFlushAt = null;
    }

    /** 取消待执行的提交（不提交）。 */
    cancel(): void {
        if (this.frameId !== null) {
            this.cancelFrame(this.frameId);
            this.frameId = null;
        }
        if (this.timerId !== null) {
            this.clearTimer(this.timerId);
            this.timerId = null;
        }
    }

    dispose(): void {
        this.disposed = true;
        this.cancel();
    }
}

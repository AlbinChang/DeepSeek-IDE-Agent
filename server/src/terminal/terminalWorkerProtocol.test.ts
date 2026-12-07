import { describe, expect, it } from 'vitest';
import {
    isMainToTerminalWorkerMessage,
    isTerminalWorkerToMainMessage,
    TERMINAL_WORKER_PROTOCOL_VERSION,
} from './terminalWorkerProtocol';

describe('terminalWorkerProtocol', () => {
    it('接受全部主进程控制消息', () => {
        const messages = [
            { type: 'terminal.create', requestId: '1', params: { userId: 'u' } },
            { type: 'terminal.input', sessionId: 's', data: '' },
            { type: 'terminal.resize', sessionId: 's', cols: 80, rows: 24 },
            { type: 'terminal.destroy', sessionId: 's' },
            { type: 'terminal.snapshot', requestId: '2', sessionId: 's' },
            { type: 'terminal.shutdown' },
        ];
        expect(messages.every(isMainToTerminalWorkerMessage)).toBe(true);
    });

    it('拒绝缺字段、错误类型和未知消息', () => {
        expect(isMainToTerminalWorkerMessage({ type: 'terminal.create', requestId: '1', params: {} })).toBe(false);
        expect(isMainToTerminalWorkerMessage({ type: 'terminal.resize', sessionId: 's', cols: '80', rows: 24 })).toBe(false);
        expect(isMainToTerminalWorkerMessage({ type: 'terminal.exec', command: 'whoami' })).toBe(false);
        expect(isMainToTerminalWorkerMessage(null)).toBe(false);
    });

    it('校验 Worker 握手版本和输出事件', () => {
        expect(isTerminalWorkerToMainMessage({
            type: 'worker.ready', protocolVersion: TERMINAL_WORKER_PROTOCOL_VERSION, pid: 123,
        })).toBe(true);
        expect(isTerminalWorkerToMainMessage({ type: 'worker.ready', protocolVersion: 999, pid: 123 })).toBe(false);
        expect(isTerminalWorkerToMainMessage({ type: 'terminal.output', sessionId: 's', data: 'ok' })).toBe(true);
        expect(isTerminalWorkerToMainMessage({ type: 'terminal.exit', sessionId: 's', exitCode: 0 })).toBe(true);
    });
});

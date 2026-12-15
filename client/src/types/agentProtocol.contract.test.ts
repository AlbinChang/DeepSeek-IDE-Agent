import { describe, expectTypeOf, it } from 'vitest';
import type { AgentEvent } from './electron';
import type { AgentSSEPayload } from '@/services/electron-bridge';
describe('Agent event public contract', () => {
    it('shares attempt reset, notice, code and session identity with window API', () => { const event: AgentEvent = {
            sessionId: 's', streamId: 'stream', type: 'notice', code: 'MODEL_SUBSTITUTION', timestamp: 1, };
        const reset: AgentSSEPayload = { sessionId: 's', streamId: 'stream', type: 'attempt_reset', turn: 2, timestamp: 2 };
        expectTypeOf<AgentEvent>().toEqualTypeOf<AgentSSEPayload>();
        expectTypeOf(event.code).toEqualTypeOf<string | undefined>();
        expectTypeOf(reset.sessionId).toEqualTypeOf<string>();
    });
});

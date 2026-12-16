import { beforeEach, describe, expect, it } from 'vitest';
import { ensureSessionPreferences, readSessionPreferences, reconcileSessionPreferences, removeSessionPreferences, resetSessionPreferencesMemory, sessionPreferencesStorageKey, updateSessionPreferences, } from '@/services/sessionPreferences';
describe('sessionPreferences', () => { beforeEach(() => { localStorage.clear();
        resetSessionPreferencesMemory();
    });
    it('isolates provider, model, reasoning effort and vision by sessionId', () => {
        const a = ensureSessionPreferences('a', { provider: 'p-a', model: 'm-a', reasoningEffort: 'high' });
        const b = ensureSessionPreferences('b', { provider: 'p-b', model: 'm-b', reasoningEffort: 'default' });
        expect(a).toMatchObject({ provider: 'p-a', model: 'm-a', reasoningEffort: 'high', visionEnabled: false });
        expect(b).toMatchObject({ provider: 'p-b', model: 'm-b', reasoningEffort: 'default', visionEnabled: false });
        updateSessionPreferences('a', { provider: 'p-a2', model: 'm-a2', reasoningEffort: 'max', visionEnabled: true });
        expect(readSessionPreferences('a')).toMatchObject({ provider: 'p-a2', model: 'm-a2', reasoningEffort: 'max', visionEnabled: true });
        expect(readSessionPreferences('b')).toMatchObject({ provider: 'p-b', model: 'm-b', reasoningEffort: 'default', visionEnabled: false });
        expect(JSON.parse(localStorage.getItem(sessionPreferencesStorageKey('a'))!)).toMatchObject({ provider: 'p-a2', visionEnabled: true });
        expect(JSON.parse(localStorage.getItem(sessionPreferencesStorageKey('b'))!)).toMatchObject({ provider: 'p-b', visionEnabled: false });
    });
    it('migrates legacy globals once and never follows later global changes', () => {
        localStorage.setItem('agent-provider', 'legacy-provider');
        localStorage.setItem('agent-model', 'legacy-model');
        localStorage.setItem('reasoning_effort', 'max');
        localStorage.setItem('vision_enabled', '1');
        expect(ensureSessionPreferences('legacy')).toEqual({
            provider: 'legacy-provider', model: 'legacy-model', reasoningEffort: 'max', visionEnabled: true, });
        expect(JSON.parse(localStorage.getItem(sessionPreferencesStorageKey('legacy'))!)).toMatchObject({ visionEnabled: true });
        localStorage.setItem('agent-provider', 'new-global-provider');
        localStorage.setItem('agent-model', 'new-global-model');
        localStorage.setItem('reasoning_effort', 'low');
        localStorage.setItem('vision_enabled', '0');
        expect(readSessionPreferences('legacy')).toEqual({
            provider: 'legacy-provider', model: 'legacy-model', reasoningEffort: 'max', visionEnabled: true, });
    });
    it('uses provided defaults for a new session and repairs malformed scoped JSON', () => {
        const fresh = ensureSessionPreferences('fresh', { provider: 'default-p', model: 'default-m', reasoningEffort: 'low' });
        expect(fresh).toMatchObject({ provider: 'default-p', model: 'default-m', reasoningEffort: 'low', visionEnabled: false });
        localStorage.setItem(sessionPreferencesStorageKey('broken'), '{broken');
        expect(ensureSessionPreferences('broken', { provider: 'fallback-p', model: 'fallback-m' })).toMatchObject({
            provider: 'fallback-p', model: 'fallback-m', reasoningEffort: 'high', visionEnabled: false, });
        expect(() => JSON.parse(localStorage.getItem(sessionPreferencesStorageKey('broken'))!)).not.toThrow();
    });
    it('removes only the target session preferences', () => { updateSessionPreferences('a', { visionEnabled: true });
        updateSessionPreferences('b', { reasoningEffort: 'max' });
        removeSessionPreferences('a');
        expect(localStorage.getItem(sessionPreferencesStorageKey('a'))).toBeNull();
        expect(localStorage.getItem(sessionPreferencesStorageKey('b'))).not.toBeNull();
        expect(readSessionPreferences('b').reasoningEffort).toBe('max');
    });
    it('reconciles a stale session model to the selected provider current modelId', () => {
        localStorage.setItem(sessionPreferencesStorageKey('stale-model'), JSON.stringify({
            provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high', visionEnabled: false,
        }));
        const next = reconcileSessionPreferences('stale-model', {}, {
            providers: [{ id: 'deepseek', modelId: 'deepseek-flash', defaultReasoningEffort: 'high' }],
            activeProvider: 'deepseek', activeModel: 'deepseek-flash',
        });
        expect(next).toMatchObject({ provider: 'deepseek', model: 'deepseek-flash' });
        expect(readSessionPreferences('stale-model').model).toBe('deepseek-flash');
    });
    it('preserves a session-selected provider while updating its model and reasoning default', () => {
        updateSessionPreferences('provider-other', { provider: 'other', model: 'other-old', reasoningEffort: 'low', visionEnabled: true });
        const next = reconcileSessionPreferences('provider-other', {}, {
            providers: [
                { id: 'deepseek', modelId: 'deepseek-flash', defaultReasoningEffort: 'high' },
                { id: 'other', modelId: 'other-new', defaultReasoningEffort: 'max' },
            ],
            activeProvider: 'deepseek', activeModel: 'deepseek-flash',
        });
        expect(next).toMatchObject({ provider: 'other', model: 'other-new', reasoningEffort: 'low', visionEnabled: true });
        expect(readSessionPreferences('provider-other').model).toBe('other-new');
    });
    it('falls back to active provider when the stored provider no longer exists', () => {
        updateSessionPreferences('removed-provider', { provider: 'removed', model: 'removed-model' });
        const next = reconcileSessionPreferences('removed-provider', {}, {
            providers: [{ id: 'deepseek', modelId: 'deepseek-flash' }],
            activeProvider: 'deepseek', activeModel: 'deepseek-flash',
        });
        expect(next).toMatchObject({ provider: 'deepseek', model: 'deepseek-flash' });
    });
    it('does not rewrite stored preferences before backend settings are loaded', () => {
        localStorage.setItem(sessionPreferencesStorageKey('before-load'), JSON.stringify({
            provider: 'other', model: 'other-model', reasoningEffort: 'high', visionEnabled: false,
        }));
        const next = reconcileSessionPreferences('before-load', {}, null);
        expect(next).toMatchObject({ provider: 'other', model: 'other-model' });
        expect(readSessionPreferences('before-load').model).toBe('other-model');
    });
});

export interface AttemptPart {
    type: string;
    content: string;
    turn?: number;
    [key: string]: any;
}

export interface AttemptMessage<T extends AttemptPart = AttemptPart> {
    content: string;
    parts: T[];
    contentMeta?: any;
    [key: string]: any;
}

/** Remove only streamed prose owned by the failed request; annotations and other turns survive. */
export function rollbackCommittedAttempt<T extends AttemptMessage>(
    message: T,
    turn: number,
): T {
    let removed = false;
    const parts = message.parts.filter((part) => {
        const owned = (part.type === 'text' || part.type === 'reasoning') && part.turn === turn;
        if (owned) removed = true;
        return !owned;
    });
    if (!removed) return message;
    return {
        ...message,
        parts,
        content: parts.filter((part) => part.type === 'text').map((part) => part.content).join(''),
        contentMeta: undefined,
    };
}

/** Apply the same reset to deltas that have not reached React state yet. */
export function rollbackPendingAttempt<T extends { kind: string; turn?: number }>(
    chunks: T[],
    turn: number,
): T[] {
    return chunks.filter((chunk) => !(
        (chunk.kind === 'text' || chunk.kind === 'reasoning') && chunk.turn === turn
    ));
}

import { GitDiffWorkerCore } from '@/git/GitDiffWorkerCore.js';
import { GIT_DIFF_WORKER_PROTOCOL_VERSION, isMainToGitDiffWorkerMessage, type GitDiffWorkerResult, type GitDiffWorkerToMainMessage, } from '@/git/gitDiffWorkerProtocol.js';
interface ParentPortLike {
    postMessage(message: unknown): void;
    on(event: 'message', listener: (event: { data: unknown;
    }) => void): void;
}
const parentPort = (process as unknown as { parentPort?: ParentPortLike;
}).parentPort;
if (!parentPort) { console.error('[GitDiffWorker] process.parentPort is unavailable; use Electron utilityProcess.');
    process.exit(2);
}
const port = parentPort;
const core = new GitDiffWorkerCore();
function send(message: GitDiffWorkerToMainMessage): void { port.postMessage(message); }
port.on('message', event => { if (!isMainToGitDiffWorkerMessage(event.data)) {
        send({ type: 'worker.error', protocolVersion: GIT_DIFF_WORKER_PROTOCOL_VERSION,
            code: 'GIT_DIFF_INVALID_MESSAGE', message: 'Invalid or unsupported Git diff worker message' });
        return;
    }
    const message = event.data;
    if (message.type === 'git-diff.shutdown') { process.exit(0);
        return;
    }
    // Pure diff work is synchronous; independent load operations may overlap in GitService.
    void Promise.resolve().then(() => core.execute(message.workspaceRoot, message.operation)).then((result: GitDiffWorkerResult) => {
        send({ type: 'git-diff.result', protocolVersion: GIT_DIFF_WORKER_PROTOCOL_VERSION, requestId: message.requestId, result });
    }).catch((error: unknown) => {
        send({ type: 'worker.error', protocolVersion: GIT_DIFF_WORKER_PROTOCOL_VERSION, requestId: message.requestId,
            code: typeof (error as { code?: unknown;
            })?.code === 'string' ? (error as { code: string;
            }).code : 'GIT_DIFF_FAILED', message: error instanceof Error ? error.message : String(error) });
    });
});
send({ type: 'worker.ready', protocolVersion: GIT_DIFF_WORKER_PROTOCOL_VERSION, pid: process.pid });
process.on('uncaughtException', error => { console.error('[GitDiffWorker] uncaughtException:', error); process.exit(1); });
process.on('unhandledRejection', reason => { console.error('[GitDiffWorker] unhandledRejection:', reason); process.exit(1); });

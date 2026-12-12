import React from 'react';
import { createRoot } from 'react-dom/client';
import { CsvTableView } from '../src/components/CsvTableView';
import type { CsvData } from '../src/utils/csvParser';
import { sliceCsvPage } from '../src/utils/csvParserProtocol';
import type { GitStatusSnapshot } from '../src/types/git';
import '../src/index.css';

const longSuffix = 'END-OF-LONG-CELL-0123456789-abcdefghijklmnopqrstuvwxyz';
const longValue = [
  '第一行：长单元格内容开始',
  `第二行：${'segment-'.repeat(60)}${longSuffix}`,
  '第三行：最后一行仍然完整',
].join('\n');

const smallCsv: CsvData = {
  delimiter: ',',
  headers: ['name', 'value'],
  rows: [
    ['long-cell', longValue],
    ['multiline-cell', 'first line\nsecond, "quoted" line\nLAST LINE'],
  ],
};

const largeCsv: CsvData = {
  delimiter: ',',
  headers: ['id', 'value'],
  rows: Array.from({ length: 50_000 }, (_, index) => [
    String(index + 1),
    `value-${index + 1}`,
  ]),
};

const scenario = new URLSearchParams(window.location.search).get('scenario');

async function renderScenario() {
  // Office 只读预览：从 public/e2e-fixtures 读取真实文档，走与编辑器一致的 base64 通道。
  if (scenario && scenario.startsWith('office-')) {
    const { default: OfficePreview } = await import('../src/components/OfficePreview');
    const renderOffice = (node: React.ReactNode) => createRoot(document.getElementById('root')!).render(
      <React.StrictMode>
        <div style={{ height: '100vh', background: '#fff' }}>{node}</div>
      </React.StrictMode>,
    );
    if (scenario === 'office-error') {
      renderOffice(
        <OfficePreview filePath="reports/missing.docx" base64={null} loading={false} error="文件不存在（E2E 模拟）" />,
      );
      return;
    }
    const files: Record<string, string> = {
      'office-docx': 'doc.docx',
      'office-xlsx': 'sheets.xlsx',
      'office-pptx': 'deck.pptx',
    };
    const file = files[scenario];
    if (!file) throw new Error(`Unknown office scenario: ${scenario}`);
    const response = await fetch(`/e2e-fixtures/${file}`);
    const buffer = await response.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    let binary = '';
    for (let index = 0; index < bytes.length; index += 1) binary += String.fromCharCode(bytes[index]);
    const base64 = btoa(binary);
    renderOffice(
      <OfficePreview filePath={`e2e-fixtures/${file}`} base64={base64} loading={false} error={null} />,
    );
    return;
  }

  if (scenario === 'git' || scenario === 'git-paged') {
    let revision = 1;
    let status: GitStatusSnapshot = {
      repoRoot: '/repo', branch: 'main', headHash: 'abcdef1234567890', revision: 'rev-1',
      ahead: 0, behind: 0, operation: 'none', structureRevision: 'structure-1',
      changes: [
        { path: 'agent.ts', index: 'M', workingTree: 'M', staged: false, unstaged: true, untracked: false, conflicted: false },
        { path: 'new.ts', index: '?', workingTree: '?', staged: false, unstaged: true, untracked: true, conflicted: false },
        ...(scenario === 'git-paged' ? [{ path: 'third.ts', index: ' ', workingTree: 'M', staged: false, unstaged: true, untracked: false, conflicted: false }] : []),
      ],
    };
    const calls: Array<{ method: string; params: any }> = [];
    const reply = (method: string, params: any, data: any) => {
      calls.push({ method, params });
      return Promise.resolve({ success: true, data });
    };
    (window as any).__gitCalls = calls;
    (window as any).electronAPI = {
      getSettings: () => Promise.resolve({ success: false }),
      syncSettings: () => Promise.resolve({ success: true }),
      getRecentWorkspaces: () => Promise.resolve([]),
      gitStatus: (params: any) => reply('status', params, status),
      gitStatusPage: (params: any) => {
        const responseLimit = scenario === 'git-paged' ? Math.min(params.limit, 2) : params.limit;
        const changes = status.changes.slice(params.offset, params.offset + responseLimit);
        const groupCounts = {
          conflicted: status.changes.filter(change => change.conflicted).length,
          staged: status.changes.filter(change => change.staged && !change.conflicted).length,
          unstaged: status.changes.filter(change => change.unstaged && !change.untracked && !change.conflicted).length,
          untracked: status.changes.filter(change => change.untracked && !change.conflicted).length,
        };
        const hasMore = params.offset + changes.length < status.changes.length;
        return reply('statusPage', params, {
          snapshot: {
            ...status,
            revision: params.summaryOnly ? '' : status.revision,
            changes,
            totalChanges: status.changes.length,
            hasMore,
            groupCounts,
          },
          page: { offset: params.offset, limit: responseLimit, totalChanges: status.changes.length, hasMore },
        });
      },
      gitBranches: (params: any) => reply('branches', params, { all: ['main', 'feature/review'], current: 'main' }),
      gitDiff: (params: any) => reply('diff', params, {
        scope: params.scope, path: params.path, binary: false, revision: status.revision,
        original: { content: params.scope === 'untracked' ? '' : 'const before = true;\n', truncated: false },
        modified: { content: `const generated = '${params.path}';\n`, truncated: false },
        patch: '-before\n+generated',
      }),
      gitStage: (params: any) => {
        status = {
          ...status,
          revision: `rev-${++revision}`,
          structureRevision: `structure-${revision}`,
          changes: status.changes.map(change => params.paths.includes(change.path)
            ? { ...change, index: change.untracked ? 'A' : 'M', workingTree: ' ', staged: true, unstaged: false, untracked: false }
            : change),
        };
        return reply('stage', params, status);
      },
      gitGenerateCommitMessage: (params: any) => reply('generate', params, {
        message: 'feat: review agent generated changes', truncated: false, excludedFiles: [], revision: status.revision,
      }),
      gitCommit: (params: any) => {
        status = { ...status, revision: `rev-${++revision}`, structureRevision: `structure-${revision}`, changes: status.changes.filter(change => !change.staged) };
        return reply('commit', params, { commit: 'fedcba0987654321', status });
      },
    };
    const [{ SourceControl }, { AgentProvider }] = await Promise.all([
      import('../src/components/SourceControl'),
      import('../src/providers/AgentContext'),
    ]);
    createRoot(document.getElementById('root')!).render(
      <AgentProvider><SourceControl /></AgentProvider>,
    );
    return;
  }

  if (scenario === 'problems') {
    const workspaceRoot = 'C:/diagnostics-e2e';
    const filePath = `${workspaceRoot}/broken.ts`;
    const source = 'export const answer: number = ;\n';
    (window as any).__E2E_WORKSPACE_ROOT__ = workspaceRoot;
    const [{ ProblemList }, { AgentProvider }, { useEditorDiagnostics }] = await Promise.all([
      import('../src/components/ProblemList'),
      import('../src/providers/AgentContext'),
      import('../src/hooks/useEditorDiagnostics'),
    ]);
    function ProblemsHarness() {
      const { scheduleDiagnostics } = useEditorDiagnostics(workspaceRoot);
      React.useEffect(() => {
        scheduleDiagnostics({ getValue: () => source }, filePath);
      }, [scheduleDiagnostics]);
      return (
        <main className="h-screen w-screen bg-[#0a0a0a]">
          <ProblemList />
        </main>
      );
    }
    createRoot(document.getElementById('root')!).render(
      <AgentProvider><ProblemsHarness /></AgentProvider>,
    );
    return;
  }

  if (scenario === 'agent-sessions') {
    const workspaceRoot = 'D:/agent-sessions-e2e';
    (window as any).__E2E_WORKSPACE_ROOT__ = workspaceRoot;
    (window as any).__E2E_USER_ID__ = 'agent-sessions-e2e-user';
    const count = Number(new URLSearchParams(window.location.search).get('count')) || 2;
    let sessions = Array.from({ length: count }, (_, index) => ({
      sessionId: `session-${index}`, userId: 'agent-sessions-e2e-user', workspaceRoot,
      title: `会话 ${index}`, createdAt: index + 1, updatedAt: index + 1, status: 'idle' as const,
    }));
    const listeners = new Set<(event: any) => void>();
    const starts: any[] = [];
    const emit = (sessionId: string, event: any) => {
      const start = starts.find(item => item.sessionId === sessionId);
      if (!start) throw new Error(`No stream for ${sessionId}`);
      for (const listener of listeners) listener({
        sessionId, streamId: `stream-${start.traceId}`, traceId: start.traceId, timestamp: Date.now(), ...event,
      });
    };
    (window as any).__agentSessionTest = { emit, starts, get sessions() { return sessions; } };
    const api: Record<string, any> = {
      getSettings: () => Promise.resolve({ success: true, settings: { providers: [{ id: 'test', name: 'Test', modelId: 'model', apiKey: 'key', baseURL: 'http://test' }], activeProvider: 'test', activeModel: 'model' } }),
      syncSettings: () => Promise.resolve({ success: true }),
      getWorkspaceStatus: () => Promise.resolve({ initialized: true, workspaceRoot }),
      initWorkspace: () => Promise.resolve({ success: true, root: workspaceRoot }),
      listAgentSessions: () => Promise.resolve({ success: true, sessions }),
      createAgentSession: ({ sessionId, title }: any) => {
        const session = { sessionId, userId: 'agent-sessions-e2e-user', workspaceRoot, title: title || '新会话', createdAt: Date.now(), updatedAt: Date.now(), status: 'idle' as const };
        const evicted = sessions.length >= 100 ? [sessions.slice().sort((a, b) => a.createdAt - b.createdAt)[0]] : [];
        const evictedIds = new Set(evicted.map(item => item.sessionId));
        sessions = [...sessions.filter(item => !evictedIds.has(item.sessionId)), session];
        return Promise.resolve({ success: true, session, evicted });
      },
      updateAgentSession: ({ sessionId, title }: any) => {
        sessions = sessions.map(item => item.sessionId === sessionId ? { ...item, title, updatedAt: Date.now() } : item);
        return Promise.resolve({ success: true, session: sessions.find(item => item.sessionId === sessionId) });
      },
      deleteAgentSession: ({ sessionId }: any) => { sessions = sessions.filter(item => item.sessionId !== sessionId); return Promise.resolve({ success: true }); },
      startAgentChat: (params: any) => { starts.push(params); return Promise.resolve(`stream-${params.traceId}`); },
      cancelAgentChat: () => {},
      onAgentEvent: (callback: (event: any) => void) => { listeners.add(callback); return () => listeners.delete(callback); },
      getAgentRecovery: () => Promise.resolve({ success: true, recovery: null }),
      discardAgentRecovery: () => Promise.resolve({ success: true }),
      clearSession: () => Promise.resolve({ success: true }),
      onSystemEvent: () => () => {},
      listFiles: () => Promise.resolve({ success: true, files: [] }),
      getAppInfo: () => Promise.resolve({ version: 'e2e' }),
      createTerminal: () => Promise.resolve({ success: true, sessionId: 'terminal-e2e', cwd: workspaceRoot }),
      onTerminalOutput: () => () => {},
      gitStatus: () => Promise.resolve({ success: false }),
    };
    (window as any).electronAPI = new Proxy(api, { get: (target, key: string) => target[key] || (() => Promise.resolve({ success: true })) });
    const [{ default: App }, { AgentProvider }] = await Promise.all([import('../src/App'), import('../src/providers/AgentContext')]);
    createRoot(document.getElementById('root')!).render(<AgentProvider><App /></AgentProvider>);
    return;
  }

  const csvData = scenario === 'large' ? largeCsv : smallCsv;
  const fileName = scenario === 'large' ? 'large.csv' : 'small.csv';
  createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <CsvTableView
        csvData={sliceCsvPage(csvData, 1, 0, 0)}
        fileName={fileName}
        onLoadPage={async (rowOffset, columnOffset) => sliceCsvPage(csvData, 1, rowOffset, columnOffset)}
      />
    </React.StrictMode>,
  );
}

void renderScenario();

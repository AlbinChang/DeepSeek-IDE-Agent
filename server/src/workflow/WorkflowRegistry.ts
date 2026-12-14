import { promises as fs } from 'node:fs';
import type { Dirent } from 'node:fs';
import * as path from 'node:path';
import yaml from 'js-yaml';

import { PathUtils } from '@/utils/PathUtils.js';
import { buildWorkflowGraph, type WorkflowGraph } from '@/workflow/WorkflowGraph.js';
import {
    lintWorkflowDocument,
    type WorkflowLintOptions,
    type WorkflowLintResult,
} from '@/workflow/workflowLint.js';
import { parseWorkflowTriggers } from '@/workflow/WorkflowTriggers.js';
import { withWorkflowAssetClassification } from '@/workflow/workflowAssetLayout.js';
import type {
    WorkflowDefinition,
    WorkflowDetail,
    WorkflowInputDefinition,
    WorkflowSummary,
    WorkflowValidationIssue,
    WorkflowValidationResult,
} from '@/workflow/types.js';

const WORKFLOW_DIRECTORY = '.workflow';
const WORKFLOW_EXTENSIONS = new Set(['.yaml', '.yml']);
const MAX_WORKFLOW_FILE_BYTES = 256 * 1024;
const MAX_SCAN_DEPTH = 3;

/**
 * `.workflow/` 下的保留资产目录：工作流脚本与静态模板放在这里，
 * 不参与工作流定义扫描。脚本引用工作区根目录 tools/、scripts/ 时给出告警。
 */
const WORKFLOW_ASSET_DIRECTORIES = new Set(['tools', 'assets']);
const ROOT_ASSET_REFERENCE = /(?<![\w./\\-])(?:\.{1,2}[/\\])?(?:tools|scripts)[/\\]/i;

function asRecord(value: unknown): Record<string, any> | undefined {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, any>
        : undefined;
}

function sequenceOf(value: unknown): unknown[] | undefined {
    if (Array.isArray(value)) return value;
    const record = asRecord(value);
    if (Array.isArray(record?.do)) return record.do;
    return undefined;
}

interface ParsedDocumentResult {
    summary: WorkflowSummary;
    issues: WorkflowValidationIssue[];
    steps?: unknown[];
    /** 解析后的原始文档（编译检查用）；YAML 解析失败时为空 */
    data?: Record<string, any>;
}

interface WorkflowFileCacheEntry {
    raw: string;
    parsed: ParsedDocumentResult;
}

interface WorkflowLintCacheEntry {
    raw: string;
    result: WorkflowLintResult;
}

interface DeepCheckCache {
    subworkflow: Map<string, Promise<boolean>>;
    assets: Map<string, Promise<boolean>>;
}

const WORKFLOW_CACHE_LIMIT = 512;
const parsedFileCache = new Map<string, WorkflowFileCacheEntry>();
const lintResultCache = new Map<string, WorkflowLintCacheEntry>();
const graphCache = new WeakMap<ParsedDocumentResult, WorkflowGraph>();

function cacheGet<K, V>(cache: Map<K, V>, key: K): V | undefined {
    const value = cache.get(key);
    if (value === undefined) return undefined;
    cache.delete(key);
    cache.set(key, value);
    return value;
}

function cacheSet<K, V>(cache: Map<K, V>, key: K, value: V): void {
    if (cache.has(key)) cache.delete(key);
    cache.set(key, value);
    if (cache.size > WORKFLOW_CACHE_LIMIT) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
    }
}

async function mapWithConcurrency<T, R>(
    items: readonly T[],
    limit: number,
    mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
    const results = new Array<R>(items.length);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
        while (true) {
            const index = cursor++;
            if (index >= items.length) return;
            results[index] = await mapper(items[index], index);
        }
    });
    await Promise.all(workers);
    return results;
}

export interface WorkflowRegistryOptions {
    /** 已知工具名，用于 validate_workflow 的 with.tools 链接检查 */
    knownTools?: Iterable<string>;
    /** 已知工作流名/相对路径，deep 模式下做子工作流链接检查 */
    knownWorkflows?: Iterable<string>;
    /** deep 模式下校验 .workflow 资产是否存在 */
    deep?: boolean;
    maxIssues?: number;
    codes?: Iterable<string>;
}

/**
 * 只读的 `.workflow` 目录注册表。
 *
 * 校验分两层：
 * - 结构校验（YAML + document/do 字段类型）；
 * - 编译检查（{@link lintWorkflowDocument}：表达式/引用/权限/可达性/schema）。
 * 两者合并到 `validation.issues`，`ok` 只由 error 决定。
 */
export class WorkflowRegistry {
    private readonly options: WorkflowRegistryOptions;
    private readonly knownTools?: Set<string>;
    private readonly knownWorkflows?: Set<string>;
    private readonly codes?: string[];
    private readonly deep: boolean;
    private readonly optionsKey: string;

    constructor(
        private readonly root: string,
        options: WorkflowRegistryOptions = {},
    ) {
        this.options = options;
        this.knownTools = options.knownTools
            ? new Set(Array.from(options.knownTools, (item) => String(item)))
            : undefined;
        this.knownWorkflows = options.knownWorkflows
            ? new Set(Array.from(options.knownWorkflows, (item) => String(item)))
            : undefined;
        this.codes = options.codes ? Array.from(options.codes, (item) => String(item)) : undefined;
        this.deep = options.deep === true;
        this.optionsKey = JSON.stringify([
            this.knownTools ? Array.from(this.knownTools).sort() : null,
            this.knownWorkflows ? Array.from(this.knownWorkflows).sort() : null,
            this.codes ? [...this.codes].sort() : null,
            this.deep,
            options.maxIssues ?? null,
        ]);
    }

    public get directory(): string {
        return path.join(this.root, WORKFLOW_DIRECTORY);
    }

    public async list(): Promise<WorkflowSummary[]> {
        const files = await this.scanFiles(this.directory, 0);
        return mapWithConcurrency(files, 16, async (file) => {
            const relativePath = PathUtils.getRelativePath(file, this.root);
            const fallbackName = path.basename(file, path.extname(file));
            try {
                const { parsed } = await this.readParsedFile(file);
                return withWorkflowAssetClassification(parsed.summary, relativePath);
            } catch (error: any) {
                return withWorkflowAssetClassification({
                    name: fallbackName,
                    path: relativePath,
                    title: fallbackName,
                    summary: `无法读取：${error?.message || String(error)}`,
                    inputs: [],
                    stepCount: 0,
                }, relativePath);
            }
        });
    }

    public async get(target: string): Promise<WorkflowDetail | null> {
        const filePath = await this.resolveFilePath(target);
        if (!filePath) return null;
        return this.getByFilePath(filePath);
    }

    private async getByFilePath(filePath: string): Promise<WorkflowDetail> {
        const relativePath = PathUtils.getRelativePath(filePath, this.root);
        const { raw, parsed } = await this.readParsedFile(filePath);
        const { issues, infos } = await this.collectIssues(parsed, relativePath, false, raw, filePath);
        const detail: WorkflowDetail = {
            summary: withWorkflowAssetClassification(parsed.summary, relativePath),
            yaml: raw,
            validation: this.buildValidation(issues, infos),
        };
        if (parsed.steps) {
            let graph = graphCache.get(parsed);
            if (!graph) {
                graph = buildWorkflowGraph(parsed.steps);
                graphCache.set(parsed, graph);
            }
            detail.graph = { ...graph };
        }
        return detail;
    }

    /** 结构问题 + 编译检查合并；bulk 模式给所有 path 加上文件前缀。 */
    private async collectIssues(
        parsed: ParsedDocumentResult,
        relativePath: string,
        prefix: boolean,
        raw: string,
        filePath: string,
        deepCache?: DeepCheckCache,
    ): Promise<{ issues: WorkflowValidationIssue[]; infos: WorkflowValidationIssue[] }> {
        const prefixPath = (issuePath: string) => (prefix ? `${relativePath}${issuePath}` : issuePath);
        const issues = parsed.issues.map((issue) => ({ ...issue, path: prefixPath(issue.path) }));
        const infos: WorkflowValidationIssue[] = [];
        if (!parsed.data) return { issues, infos };

        let lint: WorkflowLintResult;
        if (!this.deep) {
            const cacheKey = `${filePath}\u0000${this.optionsKey}`;
            const cached = cacheGet(lintResultCache, cacheKey);
            if (cached && cached.raw === raw) {
                lint = cached.result;
            } else {
                lint = await lintWorkflowDocument(parsed.data, this.buildLintOptions());
                cacheSet(lintResultCache, cacheKey, { raw, result: lint });
            }
        } else {
            const cache = deepCache ?? this.createDeepCheckCache();
            lint = await lintWorkflowDocument(parsed.data, this.buildLintOptions(cache));
        }

        const toIssue = (diagnostic: { code: string; path: string; message: string; hint?: string; severity: 'error' | 'warning' | 'info' }) => ({
            path: prefixPath(diagnostic.path),
            message: `[${diagnostic.code}] ${diagnostic.message}${diagnostic.hint ? `（${diagnostic.hint}）` : ''}`,
            severity: diagnostic.severity,
            code: diagnostic.code,
        });
        issues.push(...lint.diagnostics.map(toIssue));
        infos.push(...lint.infos.map(toIssue));
        return { issues, infos };
    }

    private createDeepCheckCache(): DeepCheckCache {
        return {
            subworkflow: new Map(),
            assets: new Map(),
        };
    }

    private buildLintOptions(deepCache?: DeepCheckCache): WorkflowLintOptions {
        if (!this.deep || !deepCache) {
            return {
                knownTools: this.knownTools,
                knownWorkflows: this.knownWorkflows,
                deep: false,
                maxIssues: this.options.maxIssues,
                codes: this.codes,
            };
        }
        return {
            knownTools: this.knownTools,
            knownWorkflows: this.knownWorkflows,
            deep: true,
            maxIssues: this.options.maxIssues,
            codes: this.codes,
            subworkflowExists: (target) => {
                let pending = deepCache.subworkflow.get(target);
                if (!pending) {
                    pending = this.resolveFilePath(target).then((resolved) => Boolean(resolved));
                    deepCache.subworkflow.set(target, pending);
                }
                return pending;
            },
            fileExists: (relative) => {
                let pending = deepCache.assets.get(relative);
                if (!pending) {
                    pending = fs.access(path.resolve(this.root, relative))
                        .then(() => true)
                        .catch(() => false);
                    deepCache.assets.set(relative, pending);
                }
                return pending;
            },
        };
    }

    private async readParsedFile(filePath: string): Promise<{
        raw: string;
        fallbackName: string;
        parsed: ParsedDocumentResult;
    }> {
        const raw = await this.readWorkflowFile(filePath);
        const fallbackName = path.basename(filePath, path.extname(filePath));
        const cached = cacheGet(parsedFileCache, filePath);
        if (cached && cached.raw === raw) {
            return { raw, fallbackName, parsed: cached.parsed };
        }
        const parsed = this.parseDocument(raw, fallbackName);
        cacheSet(parsedFileCache, filePath, { raw, parsed });
        return { raw, fallbackName, parsed };
    }

    private async readWorkflowFile(filePath: string): Promise<string> {
        const buffer = await fs.readFile(filePath);
        if (buffer.length > MAX_WORKFLOW_FILE_BYTES) {
            throw new Error(`Workflow file exceeds ${MAX_WORKFLOW_FILE_BYTES} bytes: ${filePath}`);
        }
        return buffer.toString('utf8');
    }

    private buildValidation(
        issues: WorkflowValidationIssue[],
        infos: WorkflowValidationIssue[] = [],
    ): WorkflowValidationResult {
        const errorCount = issues.filter((issue) => issue.severity === 'error').length;
        const warningCount = issues.filter((issue) => issue.severity === 'warning').length;
        return {
            ok: errorCount === 0,
            issues,
            validator: 'builtin',
            ...(infos.length ? { infos } : {}),
            errorCount,
            warningCount,
            infoCount: infos.length,
        };
    }

    /**
     * 读取并解析为可执行定义；解析失败时 validation.ok=false，steps 为空。
     */
    public async loadDefinition(target: string): Promise<WorkflowDefinition | null> {
        const filePath = await this.resolveFilePath(target);
        if (!filePath) return null;
        const relativePath = PathUtils.getRelativePath(filePath, this.root);
        const { raw, parsed } = await this.readParsedFile(filePath);
        const { issues, infos } = await this.collectIssues(parsed, relativePath, false, raw, filePath);
        const data: any = parsed.data;
        const document = (data && typeof data === 'object' && !Array.isArray(data))
            ? data as Record<string, unknown>
            : {};
        const steps = Array.isArray(data?.do) ? data.do as Record<string, any>[] : [];

        return {
            summary: withWorkflowAssetClassification(parsed.summary, relativePath),
            document,
            steps,
            yaml: raw,
            validation: this.buildValidation(issues, infos),
        };
    }

    /**
     * 校验单个 workflow；target 为空时校验全部文件。
     */
    public async validate(target?: string): Promise<WorkflowValidationResult> {
        if (target) {
            const filePath = await this.resolveFilePath(target);
            if (!filePath) {
                return {
                    ok: false,
                    issues: [{ path: '', message: `Workflow not found: ${target}`, severity: 'error' }],
                    validator: 'builtin',
                };
            }
            const detail = await this.getByFilePath(filePath);
            return detail.validation;
        }

        const files = await this.scanFiles(this.directory, 0);
        const deepCache = this.deep ? this.createDeepCheckCache() : undefined;
        const collected = await mapWithConcurrency(files, 16, async (file) => {
            const relativePath = PathUtils.getRelativePath(file, this.root);
            try {
                const { raw, parsed } = await this.readParsedFile(file);
                return await this.collectIssues(parsed, relativePath, true, raw, file, deepCache);
            } catch (error: any) {
                return {
                    issues: [{
                        path: relativePath,
                        message: error?.message || String(error),
                        severity: 'error' as const,
                    }],
                    infos: [],
                };
            }
        });
        const issues: WorkflowValidationIssue[] = [];
        const infos: WorkflowValidationIssue[] = [];
        for (const item of collected) {
            issues.push(...item.issues);
            infos.push(...item.infos);
        }
        return this.buildValidation(issues, infos);
    }

    private async scanFiles(directory: string, depth: number): Promise<string[]> {
        if (depth > MAX_SCAN_DEPTH) return [];

        let entries: Dirent[];
        try {
            entries = await fs.readdir(directory, { withFileTypes: true });
        } catch (error: any) {
            if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return [];
            throw error;
        }

        const files: string[] = [];
        const subdirectories: Promise<string[]>[] = [];
        for (const entry of entries) {
            if (entry.name.startsWith('.') && entry.isDirectory()) continue;
            if (depth === 0 && entry.isDirectory()
                && WORKFLOW_ASSET_DIRECTORIES.has(entry.name.toLowerCase())) continue;
            const absolutePath = path.join(directory, entry.name);
            if (entry.isDirectory()) {
                subdirectories.push(this.scanFiles(absolutePath, depth + 1));
                continue;
            }
            if (entry.isFile() && WORKFLOW_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
                files.push(absolutePath);
            }
        }
        for (const nested of await Promise.all(subdirectories)) {
            files.push(...nested);
        }
        return files.sort((left, right) => left.localeCompare(right));
    }

    private async resolveFilePath(target: string): Promise<string | undefined> {
        const relative = this.sanitizeTarget(target);
        const directory = this.directory;
        const extension = path.extname(relative).toLowerCase();
        const candidates = WORKFLOW_EXTENSIONS.has(extension)
            ? [path.join(directory, relative)]
            : [
                // 优先匹配规范布局 *.workflow.yaml，再兼容普通 *.yaml
                path.join(directory, `${relative}.workflow.yaml`),
                path.join(directory, `${relative}.workflow.yml`),
                path.join(directory, `${relative}.yaml`),
                path.join(directory, `${relative}.yml`),
            ];

        const resolved = await Promise.all(candidates.map(async (candidate) => {
            const absolutePath = path.resolve(candidate);
            if (!this.isInsideDirectory(directory, absolutePath)) return null;
            try {
                const stat = await fs.stat(absolutePath);
                return stat.isFile() ? absolutePath : null;
            } catch {
                return null;
            }
        }));
        const direct = resolved.find((item): item is string => Boolean(item));
        if (direct) return direct;

        // 允许用 document.name 引用（文件路径与流程名不一致时）。
        // 分层后同名资产可能位于不同主题/场景，必须全量确认唯一性，禁止静默执行第一个。
        const files = await this.scanFiles(directory, 0);
        const matched = await mapWithConcurrency(files, 16, async (file) => {
            try {
                const { parsed } = await this.readParsedFile(file);
                const name = parsed.data?.document?.name;
                return typeof name === 'string' && name.trim() === relative ? file : null;
            } catch {
                return null;
            }
        });
        const matches = matched.filter((file): file is string => Boolean(file));
        if (matches.length > 1) {
            const paths = matches.map(file => PathUtils.getRelativePath(file, this.root)).join('、');
            throw new Error(`工作流名称 "${relative}" 对应多个资产：${paths}。请使用 .workflow 下的完整相对路径。`);
        }
        return matches[0];
    }

    private sanitizeTarget(target: string): string {
        const normalized = String(target || '').trim().replace(/\\/g, '/');
        if (!normalized || normalized.includes('\0')) {
            throw new Error('Invalid workflow name');
        }
        const withoutPrefix = normalized.replace(/^\.?\/?\.workflow\//, '');
        const segments = withoutPrefix.split('/');
        if (segments.some((segment) => segment === '..' || segment === '')) {
            throw new Error('Invalid workflow path');
        }
        return withoutPrefix;
    }

    private isInsideDirectory(directory: string, candidate: string): boolean {
        const relative = path.relative(path.resolve(directory), path.resolve(candidate));
        return !!relative && !relative.startsWith('..') && !path.isAbsolute(relative);
    }

    private parseDocument(raw: string, fallbackName: string): ParsedDocumentResult {
        let data: any;
        try {
            data = yaml.load(raw);
        } catch (error: any) {
            return {
                summary: this.buildFallbackSummary(fallbackName),
                issues: [{
                    path: '/',
                    message: `YAML 解析失败：${error?.message || String(error)}`,
                    severity: 'error',
                }],
            };
        }

        const issues: WorkflowValidationIssue[] = [];
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            issues.push({ path: '/', message: 'workflow 根节点必须是对象', severity: 'error' });
            return { summary: this.buildFallbackSummary(fallbackName), issues };
        }
        issues.push(...parseWorkflowTriggers(data['x-workflow-triggers']).issues);

        const document = (data as any).document;
        if (!document || typeof document !== 'object' || Array.isArray(document)) {
            issues.push({ path: '/document', message: '缺少 document 对象', severity: 'error' });
        }

        const name = typeof document?.name === 'string' && document.name.trim()
            ? document.name.trim()
            : fallbackName;
        if (!document?.name) {
            issues.push({ path: '/document/name', message: '建议声明 document.name', severity: 'warning' });
        }

        if (document?.dsl === undefined) {
            issues.push({ path: '/document/dsl', message: '建议声明 document.dsl: 1.0.0', severity: 'warning' });
        } else if (document.dsl !== '1.0.0') {
            issues.push({
                path: '/document/dsl',
                message: `当前仅支持 DSL 1.0.0，实际为 ${String(document.dsl)}`,
                severity: 'warning',
            });
        }

        const steps = (data as any).do;
        if (!Array.isArray(steps) || steps.length === 0) {
            issues.push({ path: '/do', message: 'do 必须是非空步骤数组', severity: 'error' });
        } else {
            this.validateSequence(steps, '/do', issues);
        }

        return {
            summary: {
                name,
                path: '',
                title: typeof document?.title === 'string' ? document.title : name,
                summary: typeof document?.summary === 'string'
                    ? document.summary
                    : (typeof document?.description === 'string' ? document.description : undefined),
                version: document?.version !== undefined ? String(document.version) : undefined,
                namespace: typeof document?.namespace === 'string' ? document.namespace : undefined,
                inputs: this.extractInputs(document),
                stepCount: Array.isArray(steps) ? steps.length : 0,
            },
            issues,
            data: data as Record<string, any>,
            ...(Array.isArray(steps) ? { steps } : {}),
        };
    }

    private validateSequence(
        steps: unknown[],
        basePath: string,
        issues: WorkflowValidationIssue[],
    ): void {
        steps.forEach((step, index) => {
            const stepPath = `${basePath}/${index}`;
            const stepRecord = asRecord(step);
            if (!stepRecord) {
                issues.push({ path: stepPath, message: '步骤必须是对象', severity: 'error' });
                return;
            }
            const names = Object.keys(stepRecord);
            if (names.length === 0) {
                issues.push({ path: stepPath, message: '步骤缺少名称', severity: 'error' });
                return;
            }
            if (names.length > 1) {
                issues.push({
                    path: stepPath,
                    message: '单个步骤只应包含一个命名条目',
                    severity: 'error',
                });
            }
            for (const stepName of names) {
                const definition = asRecord(stepRecord[stepName]);
                if (!definition) {
                    issues.push({
                        path: `${stepPath}/${stepName}`,
                        message: '步骤定义必须是对象',
                        severity: 'error',
                    });
                    continue;
                }
                this.validateStepDefinition(definition, `${stepPath}/${stepName}`, issues);
            }
        });
    }

    private validateStepDefinition(
        definition: Record<string, any>,
        path: string,
        issues: WorkflowValidationIssue[],
    ): void {
        if (definition.when !== undefined
            && typeof definition.when !== 'boolean'
            && typeof definition.when !== 'number'
            && typeof definition.when !== 'string') {
            issues.push({
                path: `${path}/when`,
                message: 'when 必须是布尔值、数字或表达式字符串',
                severity: 'error',
            });
        }
        if (typeof definition.when === 'string' && !definition.when.trim()) {
            issues.push({
                path: `${path}/when`,
                message: 'when 为空字符串，将永远跳过该步骤',
                severity: 'warning',
            });
        }
        if (definition.continueOnError !== undefined && typeof definition.continueOnError !== 'boolean') {
            issues.push({
                path: `${path}/continueOnError`,
                message: 'continueOnError 必须是布尔值',
                severity: 'error',
            });
        }
        if (definition.call !== undefined && typeof definition.call !== 'string') {
            issues.push({ path: `${path}/call`, message: 'call 必须是字符串', severity: 'error' });
        }
        if (definition.run !== undefined && !asRecord(definition.run)) {
            issues.push({ path: `${path}/run`, message: 'run 必须是对象', severity: 'error' });
        }
        if (definition.with !== undefined && !asRecord(definition.with)) {
            issues.push({ path: `${path}/with`, message: 'with 必须是对象', severity: 'error' });
        }
        if (definition.then !== undefined && typeof definition.then !== 'string') {
            issues.push({ path: `${path}/then`, message: 'then 必须是字符串', severity: 'error' });
        }
        if (definition.timeout !== undefined && !asRecord(definition.timeout)) {
            issues.push({ path: `${path}/timeout`, message: 'timeout 必须是对象', severity: 'error' });
        }
        if (definition.output !== undefined && !asRecord(definition.output)) {
            issues.push({ path: `${path}/output`, message: 'output 必须是对象', severity: 'error' });
        }

        const shellConfig = asRecord(definition.run?.shell);
        if (definition.run?.shell !== undefined && !shellConfig) {
            issues.push({ path: `${path}/run/shell`, message: 'run.shell 必须是对象', severity: 'error' });
        }
        if (shellConfig && shellConfig.command !== undefined && typeof shellConfig.command !== 'string') {
            issues.push({
                path: `${path}/run/shell/command`,
                message: 'run.shell.command 必须是字符串',
                severity: 'error',
            });
        }
        const shellCommand = shellConfig?.command ?? asRecord(definition.with)?.command;
        if (typeof shellCommand === 'string' && ROOT_ASSET_REFERENCE.test(shellCommand)) {
            issues.push({
                path: shellConfig?.command !== undefined ? `${path}/run/shell/command` : `${path}/with/command`,
                message: '检测到 shell 命令引用工作区根目录的 tools/ 或 scripts/；若属于 workflow 专用脚本/资产，请移到 .workflow/tools/ 或 .workflow/assets/，并用相对路径或 $env:WORKFLOW_DIR 引用',
                severity: 'warning',
            });
        }
        const shellAcceptedExitCodes = shellConfig?.acceptedExitCodes;
        const withAcceptedExitCodes = asRecord(definition.with)?.acceptedExitCodes;
        const acceptedExitCodes = shellAcceptedExitCodes ?? withAcceptedExitCodes;
        const acceptedExitCodesPath = shellAcceptedExitCodes !== undefined
            ? `${path}/run/shell/acceptedExitCodes`
            : `${path}/with/acceptedExitCodes`;
        if (acceptedExitCodes !== undefined) {
            if (!Array.isArray(acceptedExitCodes) || acceptedExitCodes.length === 0) {
                issues.push({
                    path: acceptedExitCodesPath,
                    message: 'acceptedExitCodes 必须是非空整数数组',
                    severity: 'error',
                });
            } else if (acceptedExitCodes.some((value: unknown) =>
                typeof value !== 'number' || !Number.isInteger(value) || value < 0)) {
                issues.push({
                    path: acceptedExitCodesPath,
                    message: 'acceptedExitCodes 只能包含非负整数',
                    severity: 'error',
                });
            }
        }

        if (definition.switch !== undefined) {
            const switchConfig = asRecord(definition.switch);
            const cases = Array.isArray(definition.switch)
                ? definition.switch
                : (Array.isArray(switchConfig?.cases) ? switchConfig.cases : undefined);
            if (!Array.isArray(cases) || cases.length === 0) {
                issues.push({
                    path: `${path}/switch`,
                    message: 'switch 必须是非空 cases 数组',
                    severity: 'error',
                });
            } else {
                cases.forEach((entry: unknown, index: number) => {
                    const casePath = `${path}/switch/case-${index}`;
                    const caseRecord = asRecord(entry);
                    if (!caseRecord) {
                        issues.push({ path: casePath, message: 'switch case 必须是对象', severity: 'error' });
                        return;
                    }
                    const hasDefault = caseRecord.default !== undefined;
                    const hasWhen = caseRecord.when !== undefined;
                    if (!hasDefault && !hasWhen) {
                        issues.push({
                            path: casePath,
                            message: 'switch case 必须包含 when 或 default',
                            severity: 'error',
                        });
                    }
                    if (hasWhen
                        && typeof caseRecord.when !== 'boolean'
                        && typeof caseRecord.when !== 'number'
                        && typeof caseRecord.when !== 'string') {
                        issues.push({
                            path: `${casePath}/when`,
                            message: 'when 必须是布尔值、数字或表达式字符串',
                            severity: 'error',
                        });
                    }
                    if (hasWhen && hasDefault) {
                        issues.push({
                            path: casePath,
                            message: 'switch case 不能同时包含 when 与 default',
                            severity: 'warning',
                        });
                    }
                    const branchSteps = hasDefault
                        ? sequenceOf(caseRecord.default)
                        : sequenceOf(caseRecord);
                    if (branchSteps) {
                        this.validateSequence(branchSteps, `${casePath}/do`, issues);
                    }
                });
            }
        }

        if (definition.for !== undefined) {
            const forConfig = asRecord(definition.for);
            if (!forConfig) {
                issues.push({ path: `${path}/for`, message: 'for 必须是对象', severity: 'error' });
            } else {
                const doSteps = sequenceOf(definition.do);
                if (doSteps) this.validateSequence(doSteps, `${path}/for/do`, issues);
            }
        }

        if (definition.try !== undefined) {
            const trySteps = sequenceOf(definition.try);
            if (!trySteps) {
                issues.push({ path: `${path}/try`, message: 'try 必须是步骤数组或含 do 的对象', severity: 'error' });
            } else {
                this.validateSequence(trySteps, `${path}/try`, issues);
            }
            if (definition.catch !== undefined) {
                const catchSteps = sequenceOf(definition.catch);
                const catchRecord = asRecord(definition.catch);
                if (catchSteps) {
                    this.validateSequence(catchSteps, `${path}/catch`, issues);
                } else if (!catchRecord) {
                    issues.push({ path: `${path}/catch`, message: 'catch 必须是步骤数组或对象', severity: 'error' });
                }
                // 只有 retry 配置、没有 catch.do 也是合法用法：重试耗尽后继续抛错。
            }
        }

        if (definition.fork !== undefined) {
            const forkConfig = asRecord(definition.fork);
            const branches = Array.isArray(definition.fork)
                ? definition.fork
                : (Array.isArray(forkConfig?.branches) ? forkConfig.branches : undefined);
            if (!Array.isArray(branches) || branches.length === 0) {
                issues.push({
                    path: `${path}/fork`,
                    message: 'fork 必须是非空 branches 数组',
                    severity: 'error',
                });
            } else {
                branches.forEach((branch: unknown, index: number) => {
                    const branchSteps = sequenceOf(branch)
                        ?? (asRecord(branch) ? [branch] : undefined);
                    if (!branchSteps) {
                        issues.push({
                            path: `${path}/fork/branch-${index}`,
                            message: 'fork 分支必须是步骤数组或含 do 的对象',
                            severity: 'error',
                        });
                        return;
                    }
                    this.validateSequence(branchSteps, `${path}/fork/branch-${index}/do`, issues);
                });
            }
        }
    }

    private buildFallbackSummary(fallbackName: string): WorkflowSummary {
        return {
            name: fallbackName,
            path: '',
            title: fallbackName,
            inputs: [],
            stepCount: 0,
        };
    }

    private extractInputs(document: any): WorkflowInputDefinition[] {
        const raw = document?.input?.schema ?? document?.input ?? document?.inputs;
        if (!raw) return [];

        if (Array.isArray(raw)) {
            return raw
                .map((item: any): WorkflowInputDefinition | null => {
                    if (typeof item === 'string') return { name: item };
                    if (item && typeof item === 'object' && typeof item.name === 'string') {
                        return {
                            name: item.name,
                            type: typeof item.type === 'string' ? item.type : undefined,
                            description: typeof item.description === 'string' ? item.description : undefined,
                            required: item.required === true,
                            default: item.default,
                        };
                    }
                    return null;
                })
                .filter((item): item is WorkflowInputDefinition => item !== null);
        }

        if (typeof raw === 'object' && raw.properties && typeof raw.properties === 'object') {
            const required = new Set(Array.isArray(raw.required) ? raw.required : []);
            return Object.entries<any>(raw.properties).map(([name, schema]) => ({
                name,
                type: typeof schema?.type === 'string' ? schema.type : undefined,
                description: typeof schema?.description === 'string' ? schema.description : undefined,
                required: required.has(name),
                default: schema?.default,
            }));
        }

        return [];
    }
}

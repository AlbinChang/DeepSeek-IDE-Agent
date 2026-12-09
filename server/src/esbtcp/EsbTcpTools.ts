import { EsbTcpService } from './EsbTcpService.js';

/**
 * ESB TCP 接口测试原子工具集（esb-tcp）。
 *
 * 设计原则：
 * - 模型只接触「目标 id / 会话名」，host/port、协议参数与超时由 `.esb-tcp/tcp-targets.json` 统一管理；
 * - 每个 Agent 会话使用独立 Worker，Worker 内可管理该 Agent 的多个业务 TCP 会话。
 * - 组包/解包规则与 tcp-client 一致：msglength / strhead / ishead / encoding / maxBodyBytes。
 */
export class EsbTcpTools {
    constructor(private readonly workspaceRoot: string) {}

    private service(): EsbTcpService {
        return new EsbTcpService(this.workspaceRoot);
    }

    async listTargets(params: any, context?: any) {
        return await this.service().listTargets(context);
    }

    async openSession(params: any, context?: any) {
        return await this.service().openSession(params || {}, context);
    }

    async listSessions(params: any, context?: any) {
        return await this.service().listSessions(context);
    }

    async closeSession(params: any, context?: any) {
        return await this.service().closeSession(params || {}, context);
    }

    async send(params: any, context?: any) {
        return await this.service().send(params || {}, context);
    }

    async batch(params: any, context?: any) {
        return await this.service().batch(params || {}, context);
    }

    async listHistory(params: any, context?: any) {
        return await this.service().listHistory(params || {}, context);
    }

    static getDefinitions() {
        const targetParam = {
            type: 'string',
            description: '目标 id 或名称（见 esb_tcp_list_targets）；只配置了一个目标时可省略',
        };
        const sessionParam = {
            type: 'string',
            description: '会话名，默认取 target id；同一目标要多套协议参数时用不同会话名',
        };
        const protocolParam = {
            type: 'object',
            description: '临时覆盖组包参数（缺省用目标配置）',
            properties: {
                msglength: { type: 'integer', minimum: 1, maximum: 10, description: '报文头字节数，默认 5' },
                strhead: { type: 'boolean', description: 'true=ASCII 左补零字符串头（默认），false=大端二进制头' },
                ishead: { type: 'boolean', description: '头部长度是否计入总长，默认 false' },
                encoding: { type: 'string', description: '报文体字符集，默认 UTF-8（可选 GBK/GB18030）' },
                maxBodyBytes: { type: 'integer', minimum: 1, maximum: 67108864, description: '报文体字节上限，默认 10MB' },
            },
        };
        const timeoutParams = {
            connectTimeoutMs: { type: 'integer', minimum: 100, maximum: 120000, description: '连接超时，默认取目标配置' },
            readTimeoutMs: { type: 'integer', minimum: 100, maximum: 600000, description: '读超时，默认取目标配置' },
        };

        return [
            {
                name: 'esb_tcp_list_targets',
                description: '列出 ESB TCP 目标配置（.esb-tcp/tcp-targets.json）与会话状态；没有目标时提示如何创建配置。',
                parameters: { type: 'object', properties: {} },
            },
            {
                name: 'esb_tcp_open_session',
                description: '打开（或复用）TCP 会话：短连接做连通性探测，长连接保持 socket；返回协议参数与就绪状态。',
                parameters: {
                    type: 'object',
                    properties: {
                        target: targetParam,
                        session: sessionParam,
                        mode: { type: 'string', enum: ['SHORT', 'LONG'], description: 'SHORT=每次请求新建连接（默认），LONG=复用连接' },
                        protocol: protocolParam,
                        ...timeoutParams,
                        host: { type: 'string', description: '临时探测：直接指定目标地址（覆盖 target）' },
                        port: { type: 'integer', minimum: 1, maximum: 65535, description: '临时探测：目标端口' },
                        force: { type: 'boolean', description: '先断开再重连（改配置后使用）' },
                    },
                },
            },
            {
                name: 'esb_tcp_list_sessions',
                description: '查看 Worker 内全部 TCP 会话（模式、目标、状态、请求/失败数、空闲秒数）。',
                parameters: { type: 'object', properties: {} },
            },
            {
                name: 'esb_tcp_close_session',
                description: '关闭 TCP 会话；all=true 关闭当前 Agent 会话在当前工作区的全部业务 TCP 会话。',
                parameters: {
                    type: 'object',
                    properties: {
                        session: sessionParam,
                        target: targetParam,
                        all: { type: 'boolean', description: '关闭全部会话（忽略 session/target）' },
                    },
                },
            },
            {
                name: 'esb_tcp_send',
                description: '按协议组包并发送单条 TCP 请求，自动解析响应头与报文体；断言失败抛 E-ASSERT-001（softAssert:true 改为返回文本），dryRun=true 只组包不发送。',
                parameters: {
                    type: 'object',
                    properties: {
                        target: targetParam,
                        session: sessionParam,
                        request: { type: 'string', description: '请求报文字符串（按 encoding 编码后发送）' },
                        requestHex: { type: 'string', description: '报文体十六进制（与 request 二选一，跳过文本编码）' },
                        protocol: protocolParam,
                        mode: { type: 'string', enum: ['SHORT', 'LONG'], description: '连接模式，缺省用目标配置' },
                        ...timeoutParams,
                        timeoutMs: { type: 'integer', minimum: 100, maximum: 600000, description: '本次收发超时，缺省用 readTimeoutMs' },
                        host: { type: 'string', description: '临时探测：直接指定目标地址' },
                        port: { type: 'integer', minimum: 1, maximum: 65535, description: '临时探测：目标端口' },
                        dryRun: { type: 'boolean', description: '只组包并返回帧十六进制，不建立连接' },
                        includeHex: { type: 'boolean', description: '结果中附带请求/响应十六进制（排障用）' },
                        assertContains: { type: 'array', items: { type: 'string' }, description: '响应必须包含的文本' },
                        assertNotContains: { type: 'array', items: { type: 'string' }, description: '响应不得包含的文本' },
                        softAssert: { type: 'boolean', description: '断言失败时不抛错，改为返回 ASSERT_FAIL 文本（默认抛 E-ASSERT-001）' },
                        outputFormat: {
                            type: 'string',
                            enum: ['text', 'json'],
                            description: 'json=返回结构化结果（workflow 步骤取值/判断用），默认 text',
                        },
                    },
                },
            },
            {
                name: 'esb_tcp_batch',
                description: '顺序执行多条 TCP 用例（cases 数组或工作区 caseFile），支持断言与失败统计；有失败抛 E-TEST-001（allowFailure:true 只回报统计）。',
                parameters: {
                    type: 'object',
                    properties: {
                        target: targetParam,
                        session: sessionParam,
                        protocol: protocolParam,
                        mode: { type: 'string', enum: ['SHORT', 'LONG'], description: '连接模式，缺省用目标配置' },
                        ...timeoutParams,
                        cases: {
                            type: 'array',
                            description: '内联用例：caseId/caseName/enabled/request/requestHex/protocol/assertContains/assertNotContains',
                            items: { type: 'object' },
                        },
                        caseFile: { type: 'string', description: '工作区相对路径：单个用例 JSON 或目录（兼容 tcp-client 用例格式）' },
                        stopOnFailure: { type: 'boolean', description: '首例失败即停止（其余标记 SKIPPED），默认 false' },
                        allowFailure: { type: 'boolean', description: '存在失败也不抛错，只回报统计（默认抛 E-TEST-001）' },
                        includeHex: { type: 'boolean', description: '结果中附带十六进制（排障用）' },
                        outputFormat: {
                            type: 'string',
                            enum: ['text', 'json'],
                            description: 'json=返回结构化统计（total/success/failed/cases），默认 text',
                        },
                    },
                },
            },
            {
                name: 'esb_tcp_list_history',
                description: '查看最近的 TCP 执行历史（自动落盘，含成功与失败），可按 traceId 过滤并取回完整请求文本。',
                parameters: {
                    type: 'object',
                    properties: {
                        limit: { type: 'integer', minimum: 1, maximum: 50, description: '返回条数，默认 10（最新在前）' },
                        traceId: { type: 'string', description: '只看指定 traceId' },
                        includeRequest: { type: 'boolean', description: '返回完整请求文本（可直接复现）' },
                    },
                },
            },
        ];
    }
}

import React, { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, FileSpreadsheet, FileText, Loader2, Presentation } from 'lucide-react';
import {
    OFFICE_PREVIEW_MAX_BYTES,
    base64ToArrayBuffer,
    estimateBase64Bytes,
    formatOfficeBytes,
    resolveOfficePreviewKind,
    type XlsxPreviewResult,
} from '@/utils/officePreview';
import { parseXlsxForPreviewAsync } from '@/utils/xlsxPreviewClient';

const DocxPreview = lazy(() => import('./office/DocxPreview'));
const PptxPreview = lazy(() => import('./office/PptxPreview'));
const XlsxPreview = lazy(() => import('./office/XlsxPreview'));

interface OfficePreviewProps {
    filePath: string;
    /** 通过 IPC 读到的 base64；null 表示尚未读到。 */
    base64: string | null;
    loading: boolean;
    error: string | null;
}

const KIND_META = {
    docx: { label: 'DOCX', icon: FileText, color: 'text-sky-600 bg-sky-50 ring-sky-200' },
    xlsx: { label: 'XLSX', icon: FileSpreadsheet, color: 'text-emerald-600 bg-emerald-50 ring-emerald-200' },
    pptx: { label: 'PPTX', icon: Presentation, color: 'text-orange-600 bg-orange-50 ring-orange-200' },
} as const;

function Notice({ title, detail }: { title: string; detail?: string }) {
    return (
        <div className="flex h-full flex-col items-center justify-center gap-2 bg-[#eef0f3] px-8 text-center">
            <AlertTriangle size={22} className="text-amber-500" />
            <div className="text-[10pt] font-medium text-slate-600">{title}</div>
            {detail && <div className="max-w-[560px] break-words text-[8.5pt] text-slate-500">{detail}</div>}
        </div>
    );
}

/**
 * Office 只读预览入口：按扩展名分派 DOCX / XLSX / PPTX，统一负责
 * 二进制解码、体积限制、xlsx 解析（Worker）与各格式的懒加载。
 *
 * 只读边界：不提供任何编辑、保存或格式化操作，渲染容器无 contenteditable。
 */
export const OfficePreview: React.FC<OfficePreviewProps> = ({ filePath, base64, loading, error }) => {
    const kind = resolveOfficePreviewKind(filePath);
    const meta = kind ? KIND_META[kind] : null;

    // 先按 base64 长度估算体积，超限时完全不解码：atob + 逐字节拷贝会在主线程阻塞数百毫秒。
    const estimatedBytes = useMemo(() => (base64 ? estimateBase64Bytes(base64) : 0), [base64]);
    const tooLarge = estimatedBytes > OFFICE_PREVIEW_MAX_BYTES;

    const decoded = useMemo(() => {
        if (!base64 || tooLarge) return { data: null as ArrayBuffer | null, failed: false };
        try {
            return { data: base64ToArrayBuffer(base64), failed: false };
        } catch {
            return { data: null as ArrayBuffer | null, failed: true };
        }
    }, [base64, tooLarge]);
    const data = decoded.data;

    const [xlsxResult, setXlsxResult] = useState<XlsxPreviewResult | null>(null);
    const [xlsxError, setXlsxError] = useState<string | null>(null);
    const [xlsxParsing, setXlsxParsing] = useState(false);

    useEffect(() => {
        if (kind !== 'xlsx' || !data || tooLarge) {
            setXlsxResult(null);
            setXlsxError(null);
            setXlsxParsing(false);
            return;
        }
        let cancelled = false;
        // 切换文件时立即终止旧的 xlsx Worker，避免新旧解析并行造成内存与 CPU 翻倍。
        const controller = new AbortController();
        setXlsxParsing(true);
        setXlsxError(null);
        setXlsxResult(null);
        parseXlsxForPreviewAsync(data, {}, undefined, controller.signal)
            .then((result) => {
                if (!cancelled) setXlsxResult(result);
            })
            .catch((reason: unknown) => {
                if (cancelled || controller.signal.aborted) return;
                setXlsxError(reason instanceof Error ? reason.message : String(reason));
            })
            .finally(() => {
                if (!cancelled) setXlsxParsing(false);
            });
        return () => {
            cancelled = true;
            controller.abort();
        };
    }, [kind, data, tooLarge]);

    const header = (
        <div className="flex shrink-0 items-center gap-2 border-b border-slate-200 bg-white px-3 py-1.5">
            {meta && (
                <span className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[8pt] font-bold ring-1 ${meta.color}`}>
                    <meta.icon size={10} />
                    {meta.label}
                </span>
            )}
            <span className="truncate text-[9pt] text-slate-600">{filePath.split(/[/\\]/).pop()}</span>
            <span className="ml-auto shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[8pt] text-slate-500">只读预览</span>
        </div>
    );

    let body: React.ReactNode;
    if (loading) {
        body = (
            <div className="flex h-full items-center justify-center gap-2 bg-[#eef0f3] text-[9pt] text-slate-500">
                <Loader2 size={14} className="animate-spin" />
                正在读取文件...
            </div>
        );
    } else if (error) {
        body = <Notice title="文件读取失败" detail={error} />;
    } else if (!kind) {
        body = <Notice title="暂不支持预览该格式" detail="目前支持 .docx / .xlsx / .pptx（含 docm/xlsm/pptm）。" />;
    } else if (tooLarge) {
        body = (
            <Notice
                title="文件过大，已跳过预览"
                detail={`${formatOfficeBytes(estimatedBytes)} 超过预览上限 ${formatOfficeBytes(OFFICE_PREVIEW_MAX_BYTES)}；可改用文本模式查看结构，或用 Agent 的 office_read 读取内容。`}
            />
        );
    } else if (decoded.failed) {
        body = <Notice title="文件内容无法解码" detail="文件可能已损坏，或不是有效的 Office 文档。" />;
    } else if (!data) {
        body = <Notice title="文件内容为空" detail="请确认文件未损坏或为空文档。" />;
    } else if (kind === 'xlsx') {
        if (xlsxParsing) {
            body = (
                <div className="flex h-full items-center justify-center gap-2 bg-white text-[9pt] text-slate-500">
                    <Loader2 size={14} className="animate-spin" />
                    正在解析工作簿...
                </div>
            );
        } else if (xlsxError) {
            body = <Notice title="XLSX 解析失败" detail={xlsxError} />;
        } else if (xlsxResult) {
            body = (
                <Suspense fallback={<div className="flex h-full items-center justify-center text-[9pt] text-slate-500">加载表格视图...</div>}>
                    <XlsxPreview result={xlsxResult} />
                </Suspense>
            );
        } else {
            body = <Notice title="没有可预览的内容" />;
        }
    } else if (kind === 'docx') {
        body = (
            <Suspense fallback={<div className="flex h-full items-center justify-center bg-[#eef0f3] text-[9pt] text-slate-500">加载 DOCX 渲染器...</div>}>
                <DocxPreview data={data} />
            </Suspense>
        );
    } else {
        body = (
            <Suspense fallback={<div className="flex h-full items-center justify-center bg-[#eef0f3] text-[9pt] text-slate-500">加载 PPTX 渲染器...</div>}>
                <PptxPreview data={data} />
            </Suspense>
        );
    }

    return (
        <div className="flex h-full min-h-0 flex-col">
            {header}
            <div className="min-h-0 flex-1">{body}</div>
        </div>
    );
};

export default OfficePreview;
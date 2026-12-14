import React, { useEffect, useRef, useState } from 'react';
import { Loader2, AlertTriangle } from 'lucide-react';
// 以静态资源方式加载 UMD 构建：pptx-preview 的 ESM 产物在浏览器运行时依赖 node 内置模块
// 的 shim，会抛 "Cannot convert undefined or null to object"；UMD 构建已内联这些依赖，实测可渲染。
import pptxPreviewUrl from 'pptx-preview/dist/pptx-preview.umd.js?url';

interface PptxPreviewProps {
    /** 已解码的演示文稿二进制。 */
    data: ArrayBuffer;
}

interface PptxPreviewer {
    preview: (buffer: ArrayBuffer) => Promise<unknown>;
}

interface PptxPreviewModule {
    init: (element: HTMLElement, options?: { width?: number; height?: number }) => PptxPreviewer;
}

declare global {
    interface Window {
        pptxPreview?: PptxPreviewModule;
    }
}

const SLIDE_WIDTH = 960;
const SLIDE_HEIGHT = 540;

let modulePromise: Promise<PptxPreviewModule> | null = null;

/** 首次使用时注入 UMD 脚本（约 1.76MB，仅在打开 pptx 时加载），之后复用全局对象。 */
function loadPptxPreview(): Promise<PptxPreviewModule> {
    if (window.pptxPreview) return Promise.resolve(window.pptxPreview);
    if (!modulePromise) {
        modulePromise = new Promise<PptxPreviewModule>((resolve, reject) => {
            const script = document.createElement('script');
            script.src = pptxPreviewUrl;
            script.async = true;
            script.onload = () => {
                if (window.pptxPreview) resolve(window.pptxPreview);
                else reject(new Error('pptx-preview 脚本已加载但未注册全局对象'));
            };
            script.onerror = () => {
                modulePromise = null;
                reject(new Error('pptx-preview 资源加载失败'));
            };
            document.head.appendChild(script);
        });
    }
    return modulePromise;
}

/**
 * PPTX 只读预览：pptx-preview 把幻灯片解析为绝对定位 DOM（文本、形状、图片、表格）。
 *
 * 实测：3 页 / 11.6KB 首次 42ms；20 页 / 27KB 15~22ms。库内含 echarts 依赖（体积偏大），
 * 但只在打开 pptx 时懒加载，不影响编辑器主包。
 */
export const PptxPreview: React.FC<PptxPreviewProps> = ({ data }) => {
    const containerRef = useRef<HTMLDivElement>(null);
    const [rendering, setRendering] = useState(true);
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        const container = containerRef.current;
        if (!container) return;
        let cancelled = false;
        setRendering(true);
        setError(null);
        container.innerHTML = '';

        loadPptxPreview()
            .then((module) => {
                if (cancelled) return undefined;
                const previewer = module.init(container, { width: SLIDE_WIDTH, height: SLIDE_HEIGHT });
                return previewer.preview(data.slice(0));
            })
            .then(() => {
                if (!cancelled) setRendering(false);
            })
            .catch((reason: unknown) => {
                if (cancelled) return;
                setRendering(false);
                setError(reason instanceof Error ? reason.message : String(reason));
            });

        return () => {
            cancelled = true;
            container.innerHTML = '';
        };
    }, [data]);

    if (error) {
        return (
            <div className="flex h-full flex-col items-center justify-center gap-2 bg-[#eef0f3] px-8 text-center">
                <AlertTriangle size={22} className="text-amber-500" />
                <div className="text-[10pt] font-medium text-slate-600">PPTX 渲染失败</div>
                <div className="max-w-[560px] break-words text-[8.5pt] text-slate-500">{error}</div>
            </div>
        );
    }

    return (
        <div className="relative h-full overflow-auto bg-[#eef0f3] py-6">
            <style>{`
                .pptx-preview-slide-wrapper {
                    content-visibility: auto;
                    contain-intrinsic-size: auto 540px;
                }
            `}</style>
            {rendering && (
                <div className="pointer-events-none absolute inset-x-0 top-0 z-10 flex items-center justify-center gap-2 bg-[#eef0f3]/90 py-2 text-[9pt] text-slate-500">
                    <Loader2 size={13} className="animate-spin" />
                    正在渲染幻灯片...
                </div>
            )}
            <div className="mx-auto w-fit rounded-sm bg-white shadow-[0_1px_3px_rgba(15,23,42,0.16)]">
                <div ref={containerRef} style={{ width: SLIDE_WIDTH }} />
            </div>
        </div>
    );
};

export default PptxPreview;
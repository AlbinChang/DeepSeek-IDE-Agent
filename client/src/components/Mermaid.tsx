import React, { useEffect, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import { ContextMenu, ContextMenuItem } from '@/components/ContextMenu';

interface MermaidProps {
    chart: string;
}

type MermaidRuntime = {
    initialize: (config: Record<string, unknown>) => void;
    render: (id: string, chart: string) => Promise<{ svg: string }>;
};

let mermaidRuntimePromise: Promise<MermaidRuntime> | null = null;
let mermaidInitialized = false;

const getMermaidRuntime = async (): Promise<MermaidRuntime> => {
    if (!mermaidRuntimePromise) {
        mermaidRuntimePromise = import('mermaid').then((mod) => {
            const runtime = ((mod as any).default || mod) as MermaidRuntime;
            if (!mermaidInitialized) {
                // 核心初始化逻辑仅执行一次，避免重复初始化带来的状态抖动。
                runtime.initialize({
                    startOnLoad: false,
                    theme: 'base',
                    themeVariables: {
                        primaryColor: '#000000',
                        primaryTextColor: '#FFFFFF',
                        primaryBorderColor: '#FFFFFF',
                        lineColor: '#FFFFFF',
                        secondaryColor: '#000000',
                        tertiaryColor: '#000000',
                        fontSize: '12px',
                        fontFamily: 'JetBrains Mono, Menlo, monospace',
                        nodeBorder: '#FFFFFF',
                        mainBkg: '#000000',
                        clusterBkg: '#000000',
                        clusterBorder: '#FFFFFF',
                        defaultLinkColor: '#FFFFFF',
                        titleColor: '#FFFFFF',
                        edgeLabelBackground: '#000000',
                    },
                    securityLevel: 'loose',
                });
                mermaidInitialized = true;
            }

            return runtime;
        });
    }

    return mermaidRuntimePromise;
};

/**
 * Mermaid 输出的 SVG 会经 dangerouslySetInnerHTML 进 DOM。这里保持 securityLevel=loose
 * 以保留 <br/> 等既有排版，但必须剥掉脚本类节点、事件属性与 javascript: URL，
 * 否则图内的 HTML 标签就是一条可执行载荷。
 */
const MERMAID_ALLOWED_TAGS = new Set([
    'svg', 'g', 'defs', 'symbol', 'use', 'marker', 'pattern', 'mask', 'clippath',
    'lineargradient', 'radialgradient', 'stop', 'filter', 'fegaussianblur', 'feoffset',
    'femerge', 'femergenode', 'fecolormatrix', 'feflood', 'fecomposite', 'feblend',
    'fedropshadow', 'fediffuselighting', 'fespecularlighting', 'fedisplacementmap',
    'feturbulence', 'fetile', 'feimage', 'path', 'rect', 'circle', 'ellipse', 'line',
    'polyline', 'polygon', 'text', 'tspan', 'textpath', 'image', 'a',
    'foreignobject', 'div', 'span', 'p', 'br', 'b', 'i', 'em', 'strong', 'code', 'pre',
    'ul', 'ol', 'li', 'u', 's', 'sub', 'sup', 'font', 'hr',
    'table', 'thead', 'tbody', 'tr', 'td', 'th',
    // mermaid 的主题样式只存在于渲染时插入的 <style> 里（节点填充/描边/文字色全在 CSS），
    // 白名单漏掉它会让所有流程图退回 SVG 默认黑填充 —— 内容被"裁剪"而不是被"清洗"了。
    'style', 'title', 'desc', 'switch',
]);

const UNSAFE_URL = /^(?:javascript|vbscript|data:text\/html)/i;

function sanitizeStyleText(value: string): string {
    return value
        .replace(/@import[^;]*;/gi, '')
        .replace(/expression\s*\(/gi, '')
        .replace(/url\s*\(\s*['"]?\s*(?:https?|javascript):/gi, 'url(');
}

/** 宿主每次重渲染都会对同一份 svg 反复清洗（DOMParser + XMLSerializer 约 1–5ms/块），按串缓存。 */
const mermaidSanitizeCache = new Map<string, string>();

function sanitizeMermaidSvgCached(svg: string): string {
    const hit = mermaidSanitizeCache.get(svg);
    if (hit !== undefined) return hit;
    const cleaned = sanitizeMermaidSvg(svg);
    if (mermaidSanitizeCache.size > 32) mermaidSanitizeCache.clear();
    mermaidSanitizeCache.set(svg, cleaned);
    return cleaned;
}

function sanitizeMermaidAttributes(el: Element): void {
    for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        const value = attr.value;
        if (name.startsWith('on')) {
            el.removeAttribute(attr.name);
            continue;
        }
        if (name === 'style') {
            if (/url\s*\(\s*['"]?\s*(?:javascript|data):|expression\s*\(|behavior\s*:/i.test(value)) {
                el.removeAttribute(attr.name);
            }
            continue;
        }
        if (name === 'href' || name === 'xlink:href' || name === 'src' || name === 'xlink:src') {
            // 去掉控制字符/空白后再判断：浏览器解析 URL 时同样忽略它们（java\tscript: 仍是 javascript:）
            const compact = value.replace(/[\u0000-\u0020\u00a0\u1680\u180e\u2000-\u200f\u2028\u2029\u202f\u205f\u3000\ufeff]/g, '');
            if (UNSAFE_URL.test(compact)) el.removeAttribute(attr.name);
        }
    }
}

export function sanitizeMermaidSvg(svg: string): string {
    // securityLevel=loose 下节点标签里的 HTML 会原样进 SVG，而 CSP 放行了 'unsafe-inline'
    // （内联事件处理器照常执行），所以这条清理是唯一防线。正则挡不住 <svg/onload=、
    // 实体编码和制表符分隔的 javascript:，因此优先用 DOM 白名单遍历。
    try {
        const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
        const root = doc.documentElement;
        if (!root || doc.getElementsByTagName('parsererror').length > 0) throw new Error('parse-error');
        if (root.tagName.toLowerCase() !== 'svg') throw new Error('not-svg');
        const walk = (el: Element): void => {
            for (const child of Array.from(el.children)) {
                if (!MERMAID_ALLOWED_TAGS.has(child.tagName.toLowerCase())) {
                    child.remove();
                    continue;
                }
                if (child.tagName.toLowerCase() === 'style') {
                    child.textContent = sanitizeStyleText(child.textContent || '');
                    continue;
                }
                sanitizeMermaidAttributes(child);
                walk(child);
            }
        };
        sanitizeMermaidAttributes(root);
        walk(root);
        return new XMLSerializer().serializeToString(root);
    } catch {
        // 解析失败（例如 loose 输出里有未自闭合的 HTML 标签）时回退到加强版正则，
        // 宁可少一段排版也不能留下可执行载荷。
        return svg
            .replace(/<script[\s\S]*?<\/script>/gi, '')
            .replace(/<(iframe|object|embed|link|meta|base|form)\b[\s\S]*?>/gi, '')
            .replace(/\/(on[a-z]+)\s*=/gi, ' $1=')
            .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
            .replace(/(?:href|src|xlink:href)\s*=\s*(?:"|')?[\s\u0000-\u0020]*(?:javascript|vbscript|data:text\/html)[^"'>\s]*(?:"|')?/gi, '');
    }
}

/**
 * Mermaid 渲染组件 (终极修复版)
 * 深度分析：[ID 重复]、[Mermaid内部挂起]、[DOM未就绪就渲染] 是主要死因。
 */
export const Mermaid: React.FC<MermaidProps> = ({ chart }) => {
    const [svg, setSvg] = useState<string>('');
    const [renderError, setRenderError] = useState<string | null>(null);
    const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);

    useEffect(() => {
        let isCancelled = false;
        
        // 关键点 1: 延迟执行，避开 React 初始渲染的高峰期，确保基础 DOM 环境稳定
        const timer = setTimeout(async () => {
            if (!chart || isCancelled) return;
            
            try {
                // 关键点 2: 严格的 ID 隔离
                const uniqueId = `mermaid-svg-${Math.random().toString(36).substring(2, 11)}`;
                
                // 关键点 3: 对输入进行极端清洗（移除可能导致解析失败的多余空白或不可见字符）
                const processedChart = chart.trim()
                    // securityLevel=loose 下 mermaid 会把标签里的 HTML 直接插进真实 DOM 再 draw，
                    // 等渲染完再清洗已经太晚（事件属性在渲染期就执行）。先剥掉危险标签与内联事件。
                    .replace(/<(img|iframe|script|object|embed|link|meta|base|form|video|audio|svg)\b[^>]*>/gi, "")
                    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|[^\s>]+)/gi, "")
                    .replace(/javascript\s*:/gi, "")
                    .replace(/\r/g, "")
                    .replace(/\n\s*\n/g, '\n');

                // 关键点 4: 使用 mermaid.render 的异步调用
                const mermaid = await getMermaidRuntime();
                const { svg: renderedSvg } = await mermaid.render(uniqueId, processedChart);
                
                if (!isCancelled) {
                    setSvg(renderedSvg);
                    setRenderError(null);
                }
            } catch (err: any) {
                console.error('[Mermaid-Fatal] Rendering failed:', err);
                
                // 尝试最后的补救措施：如果第一次失败，可能是内部状态污染，强制清理重试并不现实，直接显示错误
                if (!isCancelled) {
                    setRenderError(err?.message || 'MERMAID_INTERNAL_TIMEOUT_OR_SYNTAX_ERROR');
                    setSvg('');
                }
            }
        }, 100); // 100ms 缓冲时间

        return () => {
            isCancelled = true;
            clearTimeout(timer);
        };
    }, [chart]);

    useEffect(() => {
        const closeContextMenu = () => setContextMenu(null);
        window.addEventListener('click', closeContextMenu);
        return () => window.removeEventListener('click', closeContextMenu);
    }, []);

    const handleContextMenu = (e: React.MouseEvent) => {
        if (!svg) return;
        e.preventDefault();
        e.stopPropagation();
        setContextMenu({ x: e.clientX, y: e.clientY });
    };

    const openInNewTab = () => {
        if (!svg) return;
        setContextMenu(null);
        
        // 创建一个全屏查看、可缩放的 HTML 页面
        const htmlContent = `
            <!DOCTYPE html>
            <html>
            <head>
                <meta charset="UTF-8">
                <title>Mermaid Diagram Viewer</title>
                <style>
                    body { 
                        margin: 0; padding: 40px; 
                        background: #000000; color: white; 
                        display: block; 
                        text-align: center; /* 使用 text-align 而非 flex，避免超出屏幕时左侧被截断无法滚动 */
                        min-height: 100vh; overflow: auto;
                        font-family: JetBrains Mono, Menlo, monospace;
                    }
                    .container { 
                        background: #050505; 
                        border: 1px solid rgba(255,255,255,0.1); 
                        padding: 40px; 
                        border-radius: 8px; 
                        box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.5); 
                        display: inline-block;
                        text-align: left;
                        min-width: fit-content; /* 允许容器被内部 SVG 撑开 */
                    }
                    /* 放弃 width: 100%，使用 auto 恢复 SVG 原生基于 viewBox 的无限缩放渲染比例 */
                    svg { 
                        width: auto !important; 
                        height: auto !important; 
                        max-width: none !important; 
                        min-width: 800px; /* 保证基础的可读初始宽度 */
                    }
                </style>
            </head>
            <body>
                <div class="container">
                    ${sanitizeMermaidSvgCached(svg)}
                </div>
            </body>
            </html>
        `;
        const blob = new Blob([htmlContent], { type: 'text/html;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        window.open(url, '_blank');
        // 新窗口需要时间加载，稍后释放 blob，避免每次导出泄漏整页 HTML。
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
    };

    // 错误状态反馈
    if (renderError) {
        return (
            <div className="my-4 p-4 border border-red-500/20 bg-red-500/5 font-mono text-[9px] text-red-400/80 rounded-sm">
                <div className="font-bold mb-1 opacity-100 uppercase tracking-tighter border-b border-red-500/10 pb-1">渲染异常 (Rendering Fail)</div>
                <div className="opacity-70 mt-1 whitespace-pre-wrap leading-tight">{renderError}</div>
                <div className="mt-2 pt-2 border-t border-red-500/10 text-[7px] opacity-30 select-none">ID: AUTO_GENERATED_UUID</div>
            </div>
        );
    }

    return (
        <div 
            className="my-6 p-6 border border-white/5 bg-[#050505] rounded-sm flex justify-center items-center overflow-x-auto min-h-[120px] shadow-2xl relative cursor-context-menu hover:border-white/10 transition-colors group"
            onContextMenu={handleContextMenu}
            title="右键点击查看大图"
        >
            {svg ? (
                <div 
                    className="mermaid-svg-container w-full flex justify-center [&>svg]:max-w-full [&>svg]:h-auto transition-opacity duration-500 ease-in opacity-100"
                    dangerouslySetInnerHTML={{ __html: sanitizeMermaidSvgCached(svg) }} 
                />
            ) : (
                <div className="flex flex-col items-center gap-3">
                    <div className="w-4 h-4 border-2 border-white/10 border-t-white/60 rounded-full animate-spin"></div>
                    <div className="text-white/20 text-[8px] font-mono uppercase tracking-[0.5em] animate-pulse">
                        Engine_Calibrating...
                    </div>
                </div>
            )}
            
            {/* 上下文右键菜单 */}
            {contextMenu && (
                <ContextMenu
                    x={contextMenu.x}
                    y={contextMenu.y}
                    onClose={() => setContextMenu(null)}
                    testId="mermaid-context-menu"
                >
                    <ContextMenuItem
                        icon={<ExternalLink size={12} />}
                        label="在新标签页中查看 (Open in New Tab)"
                        onClick={() => {
                            openInNewTab();
                            setContextMenu(null);
                        }}
                    />
                </ContextMenu>
            )}
            
            {/* 顶角悬浮提示 */}
            <div className="absolute top-2 right-2 opacity-0 group-hover:opacity-100 transition-opacity text-[8px] text-white/20 select-none">
                右键点击查看大图
            </div>
        </div>
    );
};

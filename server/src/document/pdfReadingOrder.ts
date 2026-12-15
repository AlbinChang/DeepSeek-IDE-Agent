/**
 * PDF quality 的窄范围阅读顺序修复。
 *
 * docling.rs 2.100.1 的几何图遍历会把偏左的章节标题与左栏串成一条链，
 * 让右栏成为独立头节点；随后出现的全宽章节会被提前输出，形成
 * “左栏 → 新章节 → 右栏”。这里只在证据明确时把滞后的右栏移回新章节之前：
 * 1. 边界是 section_header；
 * 2. 边界自身或紧随其后的内容明显横跨页面；
 * 3. 边界前已有左栏内容，边界后却还有几何上位于边界上方的右栏内容。
 * 其他文档保持原始顺序。所有判断只依赖 docling 的 provenance/bbox。
 */
type Box = {
    l: number;
    t: number;
    r: number;
    b: number;
};
type Child = {
    $ref?: string;
};
function resolved(document: any, child: Child): any {
    const match = typeof child?.$ref === 'string' ? child.$ref.match(/^#\/(\w+)\/(\d+)$/) : null;
    if (!match)
        return undefined;
    const group = document?.[match[1]];
    return Array.isArray(group) ? group[Number(match[2])] : undefined;
}
function topLeftBox(document: any, item: any): { page: number;
    box: Box;
    width: number;
} | undefined { const prov = item?.prov?.[0];
    const page = Number(prov?.page_no);
    const raw = prov?.bbox;
    const size = document?.pages?.[String(page)]?.size;
    if (!Number.isInteger(page) || page <= 0 || !raw || !size)
        return undefined;
    const width = Number(size.width);
    const height = Number(size.height);
    const values = [raw.l, raw.t, raw.r, raw.b].map(Number);
    if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || values.some(v => !Number.isFinite(v))) {
        return undefined;
    }
    // docling-core 默认 BOTTOMLEFT；转成顶部向下，便于比较“位于上方”。
    const box = raw.coord_origin === 'TOPLEFT'
        ? { l: values[0], t: values[1], r: values[2], b: values[3] }
        : { l: values[0], t: height - values[1], r: values[2], b: height - values[3] };
    if (box.r < box.l || box.b < box.t)
        return undefined;
    return { page, box, width };
}
/** 返回移动的区块数；原地修改 body.children，其他文档部件保持不变。 */
export function repairPdfColumnReadingOrder(document: any): number {
    const bodyChildren: unknown = document?.body?.children;
    if (!Array.isArray(bodyChildren) || bodyChildren.length < 4)
        return 0;
    let children = bodyChildren as Child[];
    let repaired = 0;
    // 修复后重新扫描；已移回的右栏不再满足“边界之后且在边界上方”，因此会终止。
    for (let scan = 0; scan < children.length; scan += 1) { let changed = false;
        for (let index = 0; index < children.length - 1; index += 1) { const boundaryChild = children[index];
            const boundary = resolved(document, boundaryChild);
            if (boundary?.label !== 'section_header')
                continue;
            const boundaryLocation = topLeftBox(document, boundary);
            if (!boundaryLocation)
                continue;
            const { page, box: boundaryBox, width: pageWidth } = boundaryLocation;
            const next = resolved(document, children[index + 1]);
            const nextLocation = topLeftBox(document, next);
            const spansPage = (box: Box) => box.r - box.l >= pageWidth * 0.6;
            if (!spansPage(boundaryBox)
                && !(nextLocation?.page === page && spansPage(nextLocation.box))) { continue;
            }
            let leftContext = 0;
            for (let i = 0; i < index; i += 1) { const location = topLeftBox(document, resolved(document, children[i]));
                if (location?.page !== page)
                    continue;
                const center = (location.box.l + location.box.r) / 2;
                if (location.box.b <= boundaryBox.t + 0.5 && center < pageWidth / 2)
                    leftContext += 1;
            }
            if (leftContext < 2)
                continue;
            const moving = new Set<number>();
            for (let i = index + 1; i < children.length; i += 1) {
                const location = topLeftBox(document, resolved(document, children[i]));
                if (location?.page !== page)
                    continue;
                const center = (location.box.l + location.box.r) / 2;
                if (location.box.b <= boundaryBox.t + 0.5 && center > pageWidth / 2)
                    moving.add(i);
            }
            if (moving.size === 0)
                continue;
            const moved = children.filter((_, i) => moving.has(i));
            const remaining = children.filter((_, i) => !moving.has(i));
            const boundaryIndex = remaining.indexOf(boundaryChild);
            if (boundaryIndex < 0)
                throw new Error('PDF reading-order repair lost the section boundary');
            remaining.splice(boundaryIndex, 0, ...moved);
            document.body.children = remaining;
            children = remaining;
            repaired += moved.length;
            changed = true;
            break;
        }
        if (!changed)
            break;
    }
    return repaired;
}

import { describe, expect, it } from 'vitest';

import {
    COLLECT_FORM_FIELDS_SCRIPT,
    buildApplyFormFieldsScript,
    CURRENT_PAGE_URL_SCRIPT,
    selectFormMemory,
} from '@/services/PlaywrightStateStore.js';

/**
 * 表单采集/回填脚本在 Node 侧没有 DOM，用最小 DOM 桩真实执行脚本体，
 * 验证企业页面常见控件：文本域、多选组（机构树勾选）、单选组、裸 checkbox、密码过滤。
 *
 * 桩必须把 value/checked 做成**原型访问器**（浏览器形态），脚本里的
 * `Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set` 才会真正生效。
 */
class FakeEvent {
    constructor(public type: string, public init?: Record<string, unknown>) {}
}

class FakeElement {
    public _value = '';
    public _checked = false;
    public disabled = false;
    public readOnly = false;
    public id = '';
    public events: string[] = [];
    public textContent = '';
    /** 子帧桩用：跨帧元素的所属文档 / iframe 元素的子文档（真实浏览器形态） */
    public ownerDocument: any = null;
    public contentDocument: any = null;
    public eventCtors: string[] = [];
    private attrs = new Map<string, string>();
    private labelRef = '';

    constructor(public tagName: string, attrs: Record<string, string> = {}) {
        for (const [key, val] of Object.entries(attrs)) this.attrs.set(key, val);
        if (attrs.id) this.id = attrs.id;
        if (attrs.value !== undefined) this._value = attrs.value;
        if (attrs.checked !== undefined) this._checked = attrs.checked === 'true';
        if (attrs.disabled !== undefined) this.disabled = true;
        if (attrs.readonly !== undefined) this.readOnly = true;
        if (attrs.labelFor) this.labelRef = attrs.labelFor;
    }

    public getAttribute(name: string): string | null {
        return this.attrs.get(name) ?? null;
    }

    public closest(selector: string): FakeElement | null {
        if (selector !== 'label' || !this.labelRef) return null;
        const label = new FakeElement('LABEL');
        label.textContent = this.labelRef;
        return label;
    }

    public dispatchEvent(event: FakeEvent): boolean {
        this.events.push(event.type);
        this.eventCtors.push(event.constructor.name);
        return true;
    }
}

class HTMLInputElement extends FakeElement {
    constructor(attrs: Record<string, string> = {}) {
        super('INPUT', attrs);
    }
}
class HTMLTextAreaElement extends FakeElement {
    constructor(attrs: Record<string, string> = {}) {
        super('TEXTAREA', attrs);
    }
}
class HTMLSelectElement extends FakeElement {
    constructor(attrs: Record<string, string> = {}) {
        super('SELECT', attrs);
    }
}

for (const proto of [HTMLInputElement.prototype, HTMLTextAreaElement.prototype, HTMLSelectElement.prototype] as any[]) {
    Object.defineProperty(proto, 'value', {
        configurable: true,
        get(this: any) { return this._value ?? ''; },
        set(this: any, next: unknown) { this._value = String(next); },
    });
}
Object.defineProperty(HTMLInputElement.prototype, 'checked', {
    configurable: true,
    get(this: any) { return Boolean(this._checked); },
    set(this: any, next: unknown) { this._checked = Boolean(next); },
});

/** 子帧（另一 realm）的元素与事件类型：真实浏览器里跨 realm 的 instanceof 恒为 false */
class KidInput extends FakeElement {
    constructor(attrs: Record<string, string> = {}) {
        super('INPUT', attrs);
    }
}
class KidSelect extends FakeElement {
    constructor(attrs: Record<string, string> = {}) {
        super('SELECT', attrs);
    }
}
class KidEvent extends FakeEvent {}
for (const proto of [KidInput.prototype, KidSelect.prototype] as any[]) {
    Object.defineProperty(proto, 'value', {
        configurable: true,
        get(this: any) { return this._value ?? ''; },
        set(this: any, next: unknown) { this._value = String(next); },
    });
    Object.defineProperty(proto, 'checked', {
        configurable: true,
        get(this: any) { return Boolean(this._checked); },
        set(this: any, next: unknown) { this._checked = Boolean(next); },
    });
}
const KID_REALM = {
    HTMLInputElement: KidInput,
    HTMLTextAreaElement: KidInput,
    HTMLSelectElement: KidSelect,
    Event: KidEvent,
};

/**
 * 造一个「同源子帧」桩：iframe 元素带 contentDocument（另一 realm 的文档），
 * 子帧控件的 ownerDocument 指向该文档 —— 用于锁第 58 轮 R58-1 的跨帧采集/回填。
 */
function makeChildFrame(id: string, childElements: FakeElement[]) {
    const doc = makeDocument(childElements, KID_REALM);
    for (const el of childElements) el.ownerDocument = doc;
    const frame = new FakeElement('IFRAME', { id });
    frame.contentDocument = doc;
    return { frame, doc };
}

function makeDocument(elements: FakeElement[], realm?: Record<string, unknown>) {
    return {
        defaultView: realm ?? null,
        querySelectorAll: (selector: string) => {
            const wanted = selector.split(',').map((part) => part.trim().toUpperCase());
            return elements.filter((el) => wanted.includes(el.tagName));
        },
        getElementById: (id: string) => elements.find((el) => el.id === id) || null,
        querySelector: (selector: string) => {
            const match = /^label\[for="(.*)"\]$/.exec(selector);
            if (!match) return null;
            const hit = elements.find((el) => el.getAttribute('for') === match[1]);
            if (hit) return hit;
            // 控件自身通过 closest('label') 关联的场景：用 labelFor 属性造一个 label 节点
            const owned = elements.find((el) => el.getAttribute('labelFor') === match[1]);
            if (!owned) return null;
            const label = new FakeElement('LABEL');
            label.textContent = owned.getAttribute('labelText') || '';
            return label;
        },
    } as any;
}

function runScript<T>(script: string, elements: FakeElement[], url = 'https://credit.example.com/apply'): T {
    const factory = new Function(
        'document',
        'location',
        'window',
        'CSS',
        'Event',
        'HTMLInputElement',
        'HTMLTextAreaElement',
        'HTMLSelectElement',
        `return (${script});`,
    ) as (...args: unknown[]) => () => T;
    const CSS = { escape: (value: string) => value };
    const invoke = factory(
        makeDocument(elements),
        { href: url },
        { CSS },
        CSS,
        FakeEvent,
        HTMLInputElement,
        HTMLTextAreaElement,
        HTMLSelectElement,
    );
    return invoke();
}

describe('selectFormMemory（按站点选记忆）', () => {
    const memories = [
        { host: 'oa.example.com', label: 'default' },
        { host: 'credit.example.com', label: 'loan' },
        { host: 'credit.example.com', label: 'default' },
    ];

    it('同站点同 label 优先', () => {
        const choice = selectFormMemory(memories, { label: 'loan', currentHost: 'credit.example.com' });
        expect(choice.memory).toEqual({ host: 'credit.example.com', label: 'loan' });
        expect(choice.hostMatched).toBe(true);
    });

    it('同站点没有该 label 时退回同站点其它 label，而不是跨站点同 label', () => {
        const choice = selectFormMemory(memories, { label: 'missing', currentHost: 'credit.example.com' });
        expect(choice.memory?.host).toBe('credit.example.com');
        expect(choice.hostMatched).toBe(true);
    });

    it('当前站点无记忆时退回并标记 hostMatched=false', () => {
        const choice = selectFormMemory(memories, { label: 'default', currentHost: 'trade.example.com' });
        expect(choice.memory?.label).toBe('default');
        expect(choice.hostMatched).toBe(false);
    });

    it('取不到当前站点（unknown-host）时退回 label 命中', () => {
        const choice = selectFormMemory(memories, { label: 'loan', currentHost: 'unknown-host' });
        expect(choice.memory?.label).toBe('loan');
        expect(choice.hostMatched).toBe(false);
    });

    it('没有任何记忆返回 null', () => {
        expect(selectFormMemory([], { label: 'default', currentHost: 'a.com' })).toEqual({ memory: null, hostMatched: false });
    });
});

describe('COLLECT_FORM_FIELDS_SCRIPT 采集', () => {
    it('文本/文本域正常采集，密码与隐藏域跳过', () => {
        const elements = [
            new HTMLInputElement({ name: 'applicant', type: 'text', value: '张三' }),
            new HTMLTextAreaElement({ name: 'reason', value: '年假' }),
            new HTMLInputElement({ name: 'password', type: 'password', value: 'secret' }),
            new HTMLInputElement({ name: 'token', type: 'hidden', value: 'h' }),
        ];
        const result = runScript<{ url: string; fields: any[] }>(COLLECT_FORM_FIELDS_SCRIPT, elements);
        expect(result.fields.map((field) => field.key)).toEqual(['applicant', 'reason']);
    });

    it('多选按 name 归并成一条 checkbox-group，值为选中项列表', () => {
        const branches = [
            new HTMLInputElement({ name: 'branch', type: 'checkbox', value: 'BJ', checked: 'true' }),
            new HTMLInputElement({ name: 'branch', type: 'checkbox', value: 'SH' }),
            new HTMLInputElement({ name: 'branch', type: 'checkbox', value: 'GZ', checked: 'true' }),
        ];
        const result = runScript<{ fields: any[] }>(COLLECT_FORM_FIELDS_SCRIPT, branches);
        expect(result.fields).toHaveLength(1);
        expect(result.fields[0]).toMatchObject({ key: 'branch', type: 'checkbox-group', value: 'BJ,GZ' });
        expect(result.fields[0].options).toEqual(['BJ', 'SH', 'GZ']);
    });

    it('单选按 name 记录选中项', () => {
        const radios = [
            new HTMLInputElement({ name: 'priority', type: 'radio', value: 'high' }),
            new HTMLInputElement({ name: 'priority', type: 'radio', value: 'low', checked: 'true' }),
        ];
        const result = runScript<{ fields: any[] }>(COLLECT_FORM_FIELDS_SCRIPT, radios);
        expect(result.fields).toEqual([expect.objectContaining({ key: 'priority', type: 'radio', value: 'low' })]);
    });

    it('未勾选任何项时不产生记录', () => {
        const boxes = [new HTMLInputElement({ name: 'agree', type: 'checkbox', value: 'yes' })];
        expect(runScript<{ fields: any[] }>(COLLECT_FORM_FIELDS_SCRIPT, boxes).fields).toEqual([]);
    });

    it('裸 checkbox（无 value）勾选时记为 on', () => {
        const box = new HTMLInputElement({ name: 'agree', type: 'checkbox', checked: 'true' });
        expect(runScript<{ fields: any[] }>(COLLECT_FORM_FIELDS_SCRIPT, [box]).fields[0].value).toBe('on');
    });
});

describe('buildApplyFormFieldsScript 回填', () => {
    it('多选组逐个设置 checked，并派发 input/change', () => {
        const boxes = ['BJ', 'SH', 'GZ'].map((value) => new HTMLInputElement({ name: 'branch', type: 'checkbox', value }));
        const script = buildApplyFormFieldsScript([
            { key: 'branch', name: 'branch', type: 'checkbox-group', value: 'BJ,GZ' },
        ]);
        const result = runScript<{ applied: number; missing: string[] }>(script, boxes);
        expect(result).toMatchObject({ applied: 1, missing: [] });
        expect(boxes.map((box) => box.checked)).toEqual([true, false, true]);
        expect(boxes[0].events).toEqual(['input', 'change']);
    });

    it('单选只勾中目标项', () => {
        const radios = ['high', 'low'].map((value) => new HTMLInputElement({
            name: 'priority', type: 'radio', value, checked: value === 'high' ? 'true' : 'false',
        }));
        const script = buildApplyFormFieldsScript([{ key: 'priority', name: 'priority', type: 'radio', value: 'low' }]);
        runScript(script, radios);
        expect(radios.map((radio) => radio.checked)).toEqual([false, true]);
    });

    it('裸 checkbox 有期望值即勾选', () => {
        const box = new HTMLInputElement({ name: 'agree', type: 'checkbox', value: 'on' });
        const script = buildApplyFormFieldsScript([{ key: 'agree', name: 'agree', type: 'checkbox-group', value: 'on' }]);
        runScript(script, [box]);
        expect(box.checked).toBe(true);
    });

    it('页面上不存在该控件时计入 missing', () => {
        const script = buildApplyFormFieldsScript([{ key: 'gone', name: 'gone', type: 'checkbox-group', value: 'x' }]);
        const result = runScript<{ applied: number; missing: string[] }>(script, []);
        expect(result.missing).toEqual(['gone']);
        expect(result.applied).toBe(0);
    });

    it('文本字段仍走原生 setter 并触发事件', () => {
        const input = new HTMLInputElement({ name: 'applicant', type: 'text' });
        const script = buildApplyFormFieldsScript([{ key: 'applicant', name: 'applicant', type: 'text', value: '李四' }]);
        runScript(script, [input]);
        expect(input.value).toBe('李四');
        expect(input.events).toEqual(['input', 'change']);
    });
});

describe('CURRENT_PAGE_URL_SCRIPT', () => {
    it('返回当前页面 href', () => {
        expect(runScript<{ href: string }>(CURRENT_PAGE_URL_SCRIPT, [], 'https://oa.example.com/x')).toEqual({
            href: 'https://oa.example.com/x',
        });
    });
});

/**
 * 第 58 轮 R58-1（真实 Chrome 实测 T1/T2）：
 * 主帧 1 个查询框 + 同源 iframe 内 4 个控件（客户名称/票据期限/业务种类多选）全部已填值，
 * 旧采集脚本只扫 `document.querySelectorAll(...)`，`browser_form_remember` 回 `status=ok fieldCount=1`、
 * 记忆 keys 只剩 `["kw:text"]` —— 子帧字段整块**静默丢失**；旧回填同样只扫主文档，
 * iframe 字段全进 missing 并被归因成「可能页面结构已变」（真因是没进那层文档）。
 */
describe('跨同源子帧的表单采集与回填（第 58 轮 R58-1）', () => {
    it('采集：主帧与子帧控件都拿到，每个字段带 ">>" 下钻链', () => {
        const kw = new HTMLInputElement({ name: 'kw', type: 'text', value: 'KW-001' });
        const cust = new KidInput({ name: 'custName', id: 'custName', type: 'text', value: 'CUST-甲公司' });
        const term = new KidSelect({ name: 'termSel', value: '6M' });
        const { frame } = makeChildFrame('bizframe', [cust, term]);

        const result = runScript<{ fields: any[]; frameDocs: number; unreachableFrames: number }>(
            COLLECT_FORM_FIELDS_SCRIPT, [kw, frame],
        );

        expect(result.frameDocs).toBe(2);
        expect(result.unreachableFrames).toBe(0);
        expect(result.fields.map((f) => `${f.frame}|${f.key}`)).toEqual([
            '|kw', '#bizframe|custName', '#bizframe|termSel',
        ]);
    });

    it('子帧控件的 label 从所属文档取（旧写法用主文档查，恒为空）', () => {
        const kw = new HTMLInputElement({ name: 'kw', type: 'text', value: 'K' });
        const cust = new KidInput({ name: 'custName', id: 'custName', type: 'text', value: 'CUST-X' });
        const label = new FakeElement('LABEL', { for: 'custName' });
        label.textContent = '客户名称';
        const { frame } = makeChildFrame('bizframe', [cust, label]);

        const result = runScript<{ fields: any[] }>(COLLECT_FORM_FIELDS_SCRIPT, [kw, frame]);
        expect(result.fields.find((f) => f.key === 'custName')?.label).toBe('客户名称');
        // 主帧字段不带链（sanitize 会丢掉空 frame，存量记忆格式不变）
        expect(result.fields.find((f) => f.key === 'kw')?.frame).toBe('');
    });

    it('主帧与子帧同名控件不并组（各自一条记录、各带自己的链）', () => {
        const mainCb = new HTMLInputElement({ name: 'bizType', type: 'checkbox', value: 'M', checked: 'true' });
        const kidCb = new KidInput({ name: 'bizType', type: 'checkbox', value: 'YH', checked: 'true' });
        const { frame } = makeChildFrame('f1', [kidCb]);

        const result = runScript<{ fields: any[] }>(COLLECT_FORM_FIELDS_SCRIPT, [mainCb, frame]);
        expect(result.fields).toHaveLength(2);
        expect(result.fields.map((f) => `${f.frame}|${f.value}`)).toEqual(['|M', '#f1|YH']);
    });

    it('回填：按链进入子帧，并用子帧 realm 的原型 setter 与 Event', () => {
        const cust = new KidInput({ name: 'custName', id: 'custName', type: 'text' });
        const { frame } = makeChildFrame('bizframe', [cust]);
        const script = buildApplyFormFieldsScript([
            { key: 'custName', name: 'custName', id: 'custName', type: 'text', value: 'CUST-X', frame: '#bizframe' },
        ]);

        const result = runScript<{ applied: number; missing: string[]; missingFrame: string[] }>(script, [frame]);

        expect(result.applied).toBe(1);
        expect(result.missing).toEqual([]);
        expect(result.missingFrame).toEqual([]);
        expect(cust.value).toBe('CUST-X');
        // 跨 realm 派发无效（子帧组件监听的是自己 window 的 Event），必须用 KidEvent
        expect(cust.eventCtors).toEqual(['KidEvent', 'KidEvent']);
    });

    it('反向锁：子帧打不开时报 missingFrame，不再混进「页面结构已变」', () => {
        // 无 contentDocument = 跨域或 file:// 隔离子帧
        const orphan = new FakeElement('IFRAME', { id: 'xframe' });
        const script = buildApplyFormFieldsScript([
            { key: 'secret', name: 'secret', type: 'text', value: 'v', frame: '#xframe' },
        ]);

        const result = runScript<{ applied: number; missing: string[]; missingFrame: string[]; unreachableFrames: number }>(
            script, [orphan],
        );

        expect(result.applied).toBe(0);
        expect(result.unreachableFrames).toBe(1);
        expect(result.missingFrame).toEqual(['secret']);
        // 旧实现只有 missing 一个口径 → 宿主一律提示「可能页面结构已变」，误导模型去改选择器
        expect(result.missing).toEqual(['secret']);
    });

    it('向后兼容：第 56 轮及更早的记忆（无 frame 字段）仍按主文档回填', () => {
        const input = new HTMLInputElement({ name: 'applicant', type: 'text' });
        const script = buildApplyFormFieldsScript([
            { key: 'applicant', name: 'applicant', type: 'text', value: '李四' } as any,
        ]);

        const result = runScript<{ applied: number; missing: string[] }>(script, [input]);
        expect(result.applied).toBe(1);
        expect(input.value).toBe('李四');
    });
});
/**
 * OBJ / ASCII STL 文本扫描器：按字符区间解析，避免 split(/\s+/) 为每行、每个 token 分配临时数组/字符串。
 * 数值与索引解析对常见十进制走手写快路径，异常格式（十六进制、指数、NaN/Inf 等）回退 Number(slice) 保持语义一致。
 */
export function isObjWhitespace(code: number): boolean {
    return code === 32 || code === 9 || code === 11 || code === 12 || code === 13 || code === 160;
}
export function countObjTokensInRange(text: string, start: number, end: number): number { let count = 0;
    let index = start;
    while (index < end) { while (index < end && isObjWhitespace(text.charCodeAt(index)))
            index += 1;
        if (index >= end)
            break;
        count += 1;
        while (index < end && !isObjWhitespace(text.charCodeAt(index)))
            index += 1;
    }
    return count;
}
export function parseObjNumberInRange(text: string, start: number, end: number): number { if (start >= end)
        return NaN;
    let pos = start;
    let negative = false;
    const first = text.charCodeAt(pos);
    if (first === 45) { negative = true;
        pos += 1;
    } else if (first === 43) { pos += 1;
    }
    let intPart = 0;
    let intDigits = 0;
    while (pos < end) { const code = text.charCodeAt(pos);
        if (code < 48 || code > 57)
            break;
        intPart = intPart * 10 + (code - 48);
        intDigits += 1;
        pos += 1;
    }
    let fracPart = 0;
    let fracDigits = 0;
    if (pos < end && text.charCodeAt(pos) === 46) { pos += 1;
        while (pos < end) { const code = text.charCodeAt(pos);
            if (code < 48 || code > 57)
                break;
            fracPart = fracPart * 10 + (code - 48);
            fracDigits += 1;
            pos += 1;
        }
    }
    if (pos !== end || (intDigits === 0 && fracDigits === 0) || intDigits + fracDigits > 15) {
        return Number(text.slice(start, end));
    }
    const value = fracDigits > 0 ? intPart + fracPart / (10 ** fracDigits) : intPart;
    return negative ? -value : value;
}
/** @returns 0 成功；1 不足 3 个 token；2 含 NaN/Inf 等非法数值 */
export function readObjTripleInRange(text: string, start: number, end: number, out: [ number, number, number
]): number { let index = start;
    for (let component = 0; component < 3; component += 1) {
        while (index < end && isObjWhitespace(text.charCodeAt(index)))
            index += 1;
        if (index >= end)
            return 1;
        const tokenStart = index;
        while (index < end && !isObjWhitespace(text.charCodeAt(index)))
            index += 1;
        const value = parseObjNumberInRange(text, tokenStart, index);
        if (!Number.isFinite(value))
            return 2;
        out[component] = value;
    }
    return 0;
}
export function parseObjIndexInRange(text: string, start: number, end: number): number { if (start >= end)
        return 0;
    let pos = start;
    let negative = false;
    const first = text.charCodeAt(pos);
    if (first === 45) { negative = true;
        pos += 1;
    } else if (first === 43) { pos += 1;
    }
    let value = 0;
    let digits = 0;
    while (pos < end) { const code = text.charCodeAt(pos);
        if (code < 48 || code > 57)
            break;
        value = value * 10 + (code - 48);
        digits += 1;
        pos += 1;
    }
    if (pos !== end || digits === 0 || digits > 15)
        return Number(text.slice(start, end));
    return negative ? -value : value;
}

// 资料里的证件号、银行卡号：不记进资料，也不给参谋看（docs/OPS_PLAN_BUSINESS_PROFILE_CONTRACT.md §10.4）。
// 只认校验位对得上的号码，订单号、手机号、商品编码不会被误伤。

export type SensitiveKind = 'id_card' | 'bank_card';
export const SENSITIVE_MASK = '［号码已隐去］';

const ID_WEIGHT = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
const ID_CHECK = '10X98765432';

export function isIdCard(v: string): boolean {
  if (!/^\d{17}[\dX]$/.test(v)) return false;
  const month = Number(v.slice(10, 12));
  const day = Number(v.slice(12, 14));
  if (!/^(19|20)\d\d$/.test(v.slice(6, 10)) || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const sum = ID_WEIGHT.reduce((a, w, i) => a + w * Number(v[i]), 0);
  return ID_CHECK[sum % 11] === v[17];
}

export function isBankCard(v: string): boolean {
  if (!/^[3-6]\d{15,18}$/.test(v)) return false;
  let sum = 0;
  for (let i = 0; i < v.length; i++) {
    let n = Number(v[v.length - 1 - i]);
    if (i % 2) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0;
}

/** 隐去号码。号码里可以夹空格或短横（扫描件、银行卡面常见）。 */
export function maskSensitive(text: string): { text: string; found: SensitiveKind[] } {
  const found = new Set<SensitiveKind>();
  const out = text.replace(/(?<![\dA-Za-z])\d(?:[ \t-]?\d){14,18}(?:[ \t-]?[Xx])?(?![\dA-Za-z])/g, (raw) => {
    const v = raw.replace(/[ \t-]/g, '').toUpperCase();
    const kind = isIdCard(v) ? 'id_card' : isBankCard(v) ? 'bank_card' : null;
    if (!kind) return raw;
    found.add(kind);
    return SENSITIVE_MASK;
  });
  return { text: out, found: [...found] };
}

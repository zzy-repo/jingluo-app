// P3-e 脱敏合同的样本与检查器（纯 Node 数据 + 纯函数，被 p3e-* 两个测试共用）。
//
// 每个样本 = { id, text, secrets }：脱敏后的输出里**不许**出现 secrets 里的任何子串。
// 检查器 checkContract(redactor, knownDefects) 的口径：
//   unexpectedLeaks：不在 knownDefects 里却泄漏的样本（真泄漏，合同红）
//   fixedDefects：在 knownDefects 里却已不泄漏的样本（缺陷被修了，要把它从清单里删掉）
// 负控：故意不脱敏的 redactor 必须产生 unexpectedLeaks（见 p3e-redaction-contract.test.mjs）。

export const SECRET_SAMPLES = [
  { id: 'api-key-sk', text: 'key sk-abcdefghijklmnopqrstuvwx1234', secrets: ['abcdefghijklmnopqrstuvwx1234'] },
  { id: 'bearer', text: 'Authorization: Bearer BEARSECRET.part2.part3', secrets: ['BEARSECRET'] },
  { id: 'token-eq', text: 'retry token=TOKSECRET123 failed', secrets: ['TOKSECRET123'] },
  { id: 'access-token-eq', text: 'access_token=ACCSECRET456&x=1', secrets: ['ACCSECRET456'] },
  { id: 'jwt', text: 'jwt eyJhbGciOiJ.eyJzdWIiOiJ.SflKxwRJSMeKK', secrets: ['eyJzdWIiOiJ', 'SflKxwRJSMeKK'] },
  { id: 'apikey-eq', text: 'apikey=APIKEYSECRET789', secrets: ['APIKEYSECRET789'] },
  { id: 'password-eq', text: 'password=hunter2SECRET', secrets: ['hunter2SECRET'] },
  { id: 'email', text: 'contact zhangsan.secret@example.com please', secrets: ['zhangsan.secret@example.com'] },
  { id: 'phone', text: 'tel 13812345678', secrets: ['13812345678'] },
  { id: 'path-windows', text: 'open C:\\Users\\zhangsan\\Documents\\plan.txt', secrets: ['zhangsan'] },
  { id: 'path-windows-slash', text: 'open C:/Users/zhangsan/Documents/plan.txt', secrets: ['zhangsan'] },
  { id: 'path-posix-home', text: 'read /home/zhangsan/.ssh/id_rsa', secrets: ['zhangsan'] },
  { id: 'path-posix-users', text: 'read /Users/zhangsan/Library/notes', secrets: ['zhangsan'] },
  { id: 'path-content-uri', text: 'pick content://media/external/doc-SECRETID88/x', secrets: ['doc-SECRETID88'] },
  { id: 'path-file-uri', text: 'pick file:///storage/emulated/0/zhangsan/a.txt', secrets: ['zhangsan'] },
  { id: 'url-query-apikey', text: 'GET https://api.example.com/v1?api_key=URLSECRET1&a=1', secrets: ['URLSECRET1'] },
  { id: 'url-query-signature', text: 'GET https://oss.example.com/f?Signature=SIGSECRET2&Expires=1', secrets: ['SIGSECRET2'] },
]

/** 非敏感文本：脱敏后必须与输入逐字相同（不许误伤） */
export const BENIGN_SAMPLES = [
  'GET /v1/chat status=200 durationMs=123',
  'ts=1732051200000 stage=net.request reason=timeout',
  'hello world 你好 retry=3',
]

export const checkContract = (redactor, knownDefects = []) => {
  const known = new Set(knownDefects)
  const unexpectedLeaks = []
  const fixedDefects = []
  for (const sample of SECRET_SAMPLES) {
    const out = String(redactor(sample.text))
    const leaks = sample.secrets.some((secret) => out.includes(secret))
    if (leaks && !known.has(sample.id)) unexpectedLeaks.push(sample.id)
    if (!leaks && known.has(sample.id)) fixedDefects.push(sample.id)
  }
  return { unexpectedLeaks, fixedDefects }
}

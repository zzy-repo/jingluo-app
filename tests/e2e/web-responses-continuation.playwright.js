// Playwright CLI run-code function. Use a fresh browser session on the local Expo preview.
async (page) => {
  const origin = new URL(page.url()).origin
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(origin)) throw new Error('Open local Expo preview first')
  const check = (condition, message) => { if (!condition) throw new Error(message) }
  const requests = []
  const user = { id: 'delta-test-user', email: 'delta@example.invalid', username: 'Delta fixture' }
  const prompts = ['Delta fixture seed', 'Delta fixture follow-up', 'Delta fixture expired', 'Delta fixture invalid']
  const error = (status, code, message) => ({ status, json: { error: { code, message, type: 'invalid_request_error' } } })
  await page.route('**/*', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== origin) return route.abort()
    const path = url.pathname
    if (path === '/api/v1/auth/login') return route.fulfill({ json: { code: 0, data: {
      access_token: 'fixture-access-token', refresh_token: 'fixture-refresh-token', expires_in: 3600, user,
    } } })
    if (path === '/api/v1/user/profile') return route.fulfill({ json: { code: 0, data: { ...user, balance: 100 } } })
    if (path === '/api/v1/keys') return route.fulfill({ json: { key: 'fixture-model-key', code: 0, data: { key: 'fixture-model-key' } } })
    if (path === '/v1/models') return route.fulfill({ json: { data: [{ id: 'deepseek-v4.1-flash' }] } })
    if (path === '/v1/responses') {
      const body = request.postDataJSON()
      if (!body.stream) return route.fulfill({ json: { status: 'completed', output: [] } })
      const ordinal = requests.length + 1
      requests.push(body)
      if (ordinal === 3) return route.fulfill(error(404, 'previous_response_not_found', 'Previous response not found'))
      if (ordinal >= 5) return route.fulfill(error(400, 'invalid_request_error', 'Synthetic invalid parameter'))
      const id = `resp_fixture_${ordinal}`
      const text = `Fixture reply ${ordinal}`
      const item = { id: `msg_fixture_${ordinal}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }
      const frames = [
        { type: 'response.created', response: { id, status: 'in_progress', output: [] } },
        { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [], status: 'in_progress' } },
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: item.id, delta: text },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { id, status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
      ]
      return route.fulfill({ contentType: 'text/event-stream', body: frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join('') })
    }
    if (/^\/(?:api|v1)(?:\/|$)/.test(path)) return route.fulfill({ status: 404, json: { error: { code: 'fixture_route_not_defined' } } })
    // Only preview assets and screens reach Metro. Unknown traffic cannot go through its API proxy.
    if (!['document', 'script', 'stylesheet', 'font', 'image'].includes(request.resourceType())) return route.abort()
    return route.continue()
  })
  page.setDefaultTimeout(12_000)
  await page.goto(`${origin}/settings?page=auth`)
  await page.getByRole('textbox', { name: '邮箱' }).fill(user.email)
  await page.getByRole('textbox', { name: '密码' }).fill('fixture-password')
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.getByRole('textbox', { name: '密码' }).waitFor({ state: 'hidden' })
  await page.goto(`${origin}/models`)
  await page.getByRole('button', { name: /内置服务/ }).click()
  await page.getByText('已对齐', { exact: true }).waitFor()
  await page.goto(`${origin}/`)
  await page.getByRole('button', { name: '知道了' }).click({ timeout: 1500 }).catch(() => {})
  const sendButton = page.getByRole('button', { name: '发送', exact: true })
  const send = async (text) => {
    await page.getByRole('textbox', { name: '请输入消息' }).fill(text)
    await sendButton.click()
  }
  const done = async (ordinal) => {
    await page.getByText(`Fixture reply ${ordinal}`, { exact: true }).waitFor({ timeout: 15_000 })
    await sendButton.waitFor()
  }
  const itemText = (item) => typeof item.content === 'string' ? item.content : item.content.map(part => part.text).join('')
  const checkInput = (body, texts) => check(JSON.stringify(body.input.map(itemText)) === JSON.stringify(texts), `Expected input: ${texts.join(', ')}`)
  await send(prompts[0]); await done(1)
  check(requests[0].store === true && requests[0].previous_response_id === undefined, 'First round must save the response and send no previous ID')
  checkInput(requests[0], [prompts[0]])
  await send(prompts[1]); await done(2)
  check(requests[1].previous_response_id === 'resp_fixture_1', 'Second round must reference first response ID')
  checkInput(requests[1], [prompts[1]])
  await send(prompts[2]); await done(4)
  check(requests.length === 4 && requests[2].previous_response_id === 'resp_fixture_2', 'Expired ID must trigger exactly one retry')
  checkInput(requests[2], [prompts[2]])
  check(requests[3].previous_response_id === undefined, 'Fallback must omit previous ID')
  checkInput(requests[3], [prompts[0], 'Fixture reply 1', prompts[1], 'Fixture reply 2', prompts[2]])
  await send(prompts[3])
  await page.getByText(/请求没有被接受/).first().waitFor({ timeout: 15_000 })
  await sendButton.waitFor()
  check(requests.length === 5, 'Generic HTTP 400 must not trigger a fallback')
  check(requests[4].previous_response_id === 'resp_fixture_4', 'After rebuilding, the next delta must use the rebuilt response ID')
  checkInput(requests[4], [prompts[3]])
  return { status: 'passed', streamAttempts: requests.length, inputCounts: requests.map(body => body.input.length), previousIds: requests.map(body => body.previous_response_id ?? null) }
}

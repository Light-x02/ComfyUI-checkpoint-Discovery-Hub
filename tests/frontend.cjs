const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { before, after, test } = require('node:test')
const { chromium } = require('playwright')

const webRoot = process.env.COMFYUI_FRONTEND_ROOT
const extensionDir = path.resolve(__dirname, '../js')
const extensionFiles = new Set(fs.readdirSync(extensionDir))
const extensionURL = '/extensions/checkpoint-discovery-hub/CheckpointDiscoveryHub.js'
const hub = 'CheckpointDiscoveryHub'
const first = 'A/model.safetensors'
const second = 'B/model.safetensors'
const bundled = '/checkpoints/B/model.safetensors'
const emptyWorkflow = {
  id: 'e2f34f47-047f-41c8-bff0-59ff96d22283', version: 0.4, revision: 0,
  last_node_id: 0, last_link_id: 0, nodes: [], links: [], groups: [], config: {}, extra: {}
}
const outputs = ['MODEL', 'CLIP', 'VAE', 'STRING']
const objectInfo = {
  [hub]: {
    name: hub, display_name: 'Checkpoint Discovery Hub', category: 'loaders',
    python_module: 'custom_nodes.checkpoint-discovery-hub', description: '', output_node: false,
    input: { required: { selection_data: ['STRING', { default: '{}' }] } },
    input_order: { required: ['selection_data'] }, output: outputs,
    output_name: ['MODEL', 'CLIP', 'VAE', 'model_name'], output_is_list: outputs.map(() => false)
  }
}
const options = {
  clip_types: ['flux', 'stable_diffusion', 'sdxl'], clip_files: ['None', 'clip_l.safetensors'],
  clip_devices: ['default', 'cpu'], unet_dtypes: ['default', 'fp8_e4m3fn'],
  vae_files: ['pixel_space'], clip_label_map: { flux: ['clip-l', 't5xxl'] }
}
const contentTypes = {
  '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
  '.wasm': 'application/wasm', '.png': 'image/png', '.ico': 'image/x-icon', '.ttf': 'font/ttf'
}
let browser

before(async () => {
  assert.ok(webRoot && fs.existsSync(path.join(webRoot, 'index.html')), 'Set COMFYUI_FRONTEND_ROOT to the frontend static directory')
  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL })
})
after(async () => { await browser?.close() })

async function startEditor(vue, state) {
  const context = await browser.newContext({ viewport: { width: 1600, height: 1050 }, serviceWorkers: 'block' })
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  await page.addInitScript(() => {
    // Keep track of handlers that retain detached nodes, including handlers removed by an AbortSignal.
    const handlers = new Set()
    const wheelHandlers = new Set()
    const add = document.addEventListener.bind(document)
    const remove = document.removeEventListener.bind(document)
    document.addEventListener = (name, callback, options) => {
      if (name === 'click' && new Error().stack.includes('/CheckpointDiscoveryHub.js')) {
        handlers.add(callback)
        options?.signal?.addEventListener('abort', () => handlers.delete(callback), { once: true })
      }
      if (name === 'wheel' && new Error().stack.includes('/gallery.js')) wheelHandlers.add(callback)
      return add(name, callback, options)
    }
    document.removeEventListener = (name, callback, options) => {
      if (name === 'click') handlers.delete(callback)
      if (name === 'wheel') wheelHandlers.delete(callback)
      return remove(name, callback, options)
    }
    window.hubTest = {
      handlerCount: () => handlers.size,
      wheelHandlerCount: () => wheelHandlers.size,
      app: () => window.comfyAPI.app.app,
      element(id) {
        const node = this.app().graph.getNodeById(id)
        return node.widgets.find(w => w.name === 'cdh_gallery').element
      }
    }
  })

  const gallery = [first, second, bundled].map(name => {
    const modelName = name.replace(/^\/checkpoints\//, '')
    return {
      name, model_name: modelName, folder: name === bundled ? '/checkpoints/B' : modelName.split('/')[0],
      category: name === bundled ? 'checkpoints' : 'diffusion_models',
      preview_url: name === first ? '/hub-test-preview.png' : '', preview_type: name === first ? 'image' : 'none', download_url: '', tags: [], is_favorite: false
    }
  })
  await page.routeWebSocket('**/*', ws => {
    ws.send(JSON.stringify({ type: 'status', data: { sid: 'test', status: { exec_info: { queue_remaining: 0 } } } }))
  })
  await page.route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== 'http://localhost') return route.abort()
    const pathname = url.pathname
    const endpoint = pathname.replace(/^\/api(?=\/)/, '')
    const json = value => route.fulfill({ json: value })

    if (path.posix.dirname(pathname) === path.posix.dirname(extensionURL)) {
      const file = path.posix.basename(pathname)
      if (extensionFiles.has(file)) return route.fulfill({ path: path.join(extensionDir, file), contentType: contentTypes[path.extname(file)] })
    }
    if (endpoint.startsWith('/localckptgallery/')) {
      switch (endpoint.split('/').pop()) {
        case 'get_ui_state': return json(state.defaults)
        case 'set_ui_state': {
          const { state: saved, remember } = request.postDataJSON()
          state.defaults = saved
          if (remember) {
            state.profiles ||= {}
            state.profiles[saved.selected_ckpt] = { weight_dtype: saved.weight_dtype, clip: saved.clip, vae: saved.vae }
          }
          state.writes++
          return json({ status: 'ok' })
        }
        case 'get_presets': return json(state.presets || {})
        case 'model_layout': return json(state.gallery?.find(item => item.name === url.searchParams.get('ckpt_name'))?.layout ||
          { clip: url.searchParams.get('ckpt_name').startsWith('/checkpoints/'), vae: url.searchParams.get('ckpt_name').startsWith('/checkpoints/') })
        case 'get_loader_options': return json(state.options || options)
        case 'get_checkpoints': {
          const folder = url.searchParams.get('folder')
          state.folders.push(folder)
          if (state.holdFirstFolder && folder === 'A') await state.holdFirstFolder
          return json({ checkpoints: (state.gallery || gallery).filter(item => !folder || item.folder === folder)
            .map(item => ({ ...item, loader_settings: state.profiles?.[item.name] })), folders: ['A', 'B', '/checkpoints/B'], total_pages: 1, current_page: 1 })
        }
        default: throw Error('Unexpected Hub endpoint ' + endpoint)
      }
    }

    if (endpoint === '/hub-test-preview.png') return route.fulfill({
      contentType: 'image/png',
      body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAWxY90QAAAABJRU5ErkJggg==', 'base64')
    })
    if (pathname === '/user.css' || pathname === '/api/userdata/user.css') return route.fulfill({ body: '', contentType: 'text/css' })
    const file = path.join(webRoot, pathname === '/' ? 'index.html' : pathname)
    if (fs.existsSync(file) && fs.statSync(file).isFile()) return route.fulfill({ path: file, contentType: contentTypes[path.extname(file)] ?? 'application/octet-stream' })
    switch (endpoint) {
      case '/object_info': return json(objectInfo)
      case '/extensions': return json([extensionURL])
      case '/settings': return json({ 'Comfy.VueNodes.Enabled': vue, 'Comfy.TutorialCompleted': true, 'Comfy.Workflow.Persist': false })
      case '/users': return json({ storage: 'server', migrated: true })
      case '/default_workflow': return json(emptyWorkflow)
      case '/system_stats': return json({ system: { argv: [], os: 'test', comfyui_version: '0.46.0' }, devices: [] })
      case '/jobs': return json({ jobs: [], pagination: { offset: 0, limit: 20, total: 0, has_more: false } })
      case '/queue': return json({ queue_running: [], queue_pending: [] })
      case '/prompt': return json({ exec_info: { queue_remaining: 0 } })
      case '/embeddings': case '/models': case '/experiment/models': case '/userdata': case '/v2/userdata': return json([])
      default:
        if (endpoint.startsWith('/userdata/')) return route.fulfill({ status: 404 })
        return json({})
    }
  })
  try {
    await page.goto('http://localhost/', { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => window.comfyAPI?.app?.app?.graph && window.LiteGraph?.registered_node_types?.CheckpointDiscoveryHub)
    await page.evaluate(workflow => window.hubTest.app().loadGraphData(workflow), emptyWorkflow)
    assert.equal(await page.evaluate(() => window.hubTest.app().ui.settings.getSettingValue('Comfy.VueNodes.Enabled')), vue)
    return { page, context }
  } catch (error) {
    await context.close()
    throw error
  }
}

async function addHub(page, count, position = [80, 120]) {
  const id = await page.evaluate(position => {
    const app = window.hubTest.app()
    const n = window.LiteGraph.createNode('CheckpointDiscoveryHub')
    n.pos = position
    app.graph.add(n)
    app.canvas.ds.scale = 0.85
    app.canvas.ds.offset = [0, 0]
    app.canvas.setDirty(true, true)
    return n.id
  }, position)
  if (count) await waitForCards(page, id, count)
  return id
}
async function waitForCards(page, id, count) {
  try {
    await page.waitForFunction(([id, n]) => window.hubTest.element(id).querySelectorAll('.cdh-card').length === n, [id, count])
  } catch (error) {
    const status = await page.evaluate(id => window.hubTest.element(id).querySelector('.cdh-status').textContent, id)
    throw Error('Expected ' + count + ' cards. Gallery status: ' + status, { cause: error })
  }
}
function selectCard(page, id, name) {
  return page.evaluate(([id, name]) => {
    const card = [...window.hubTest.element(id).querySelectorAll('.cdh-card')].find(el => el.dataset.ckpt === name)
    card.click()
  }, [id, name])
}
function changeFolder(page, id, folder) {
  return page.evaluate(([id, value]) => {
    const select = window.hubTest.element(id).querySelector('.cdh-folder')
    select.value = value
    select.dispatchEvent(new Event('change', { bubbles: true }))
  }, [id, folder])
}
async function promptInputs(page, id) {
  return page.evaluate(async id => (await window.hubTest.app().graphToPrompt()).output[id].inputs, id)
}
function newState(defaults = { gallery_on: true }) {
  return { defaults, writes: 0, folders: [] }
}

for (const vue of [false, true]) {
  const label = vue ? 'Nodes 2.0' : 'Classic'
  test(label + ' routes wheel input to the hovered gallery and modified wheel to the workflow', async () => {
    const { page, context } = await startEditor(vue, newState())
    try {
      const models = Array.from({ length: 60 }, (_, i) => ({ name: 'model-' + i + '.safetensors' }))
      await page.route('**/localckptgallery/get_checkpoints?*', route => {
        const q = new URL(route.request().url()).searchParams.get('q')
        return route.fulfill({ json: {
          checkpoints: models.filter(item => item.name.includes(q)), current_page: 1, total_pages: 1, folders: []
        } })
      })
      const a = await addHub(page, models.length)
      const b = await addHub(page, models.length, [920, 120])
      await page.evaluate(id => window.hubTest.element(id).querySelector('.cdh-search').focus(), a)

      async function hoverCard(id) {
        const hit = await page.waitForFunction(id => {
          const grid = window.hubTest.element(id).querySelector('.cdh-scroll')
          const bounds = grid.getBoundingClientRect()
          for (const card of grid.querySelectorAll('.cdh-card')) {
            const rect = card.getBoundingClientRect()
            const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2
            if (y > bounds.top && y < bounds.bottom && card.contains(document.elementFromPoint(x, y))) return [x, y]
          }
        }, id)
        await page.mouse.move(...await hit.jsonValue())
        await hit.dispose()
      }
      const read = () => page.evaluate(ids => {
        const { graph, canvas } = window.hubTest.app()
        return {
          heights: ids.map(id => [graph.getNodeById(id).size[1], window.hubTest.element(id).offsetHeight]),
          tops: ids.map(id => window.hubTest.element(id).querySelector('.cdh-scroll').scrollTop),
          scale: canvas.ds.scale
        }
      }, [a, b])
      async function scrollCard(id, delta) {
        await hoverCard(id)
        assert.equal(await page.evaluate(() => window.hubTest.wheelHandlerCount()), 1)
        const start = await read()
        const top = start.tops[id === a ? 0 : 1]
        await page.mouse.wheel(0, delta)
        await page.waitForFunction(([id, top, sign]) =>
          (window.hubTest.element(id).querySelector('.cdh-scroll').scrollTop - top) * sign > 0,
        [id, top, Math.sign(delta)])
        const end = await read()
        assert.deepEqual(end.heights, start.heights)
        assert.equal(end.scale, start.scale)
        const other = id === a ? 1 : 0
        assert.equal(end.tops[other], start.tops[other])
      }
      await scrollCard(a, 240)
      await scrollCard(a, -120)
      await scrollCard(b, 240)
      assert.ok(await page.evaluate(id => document.activeElement === window.hubTest.element(id).querySelector('.cdh-search'), a))

      await hoverCard(b)
      const beforeZoom = await read()
      await page.keyboard.down('Control')
      await page.mouse.wheel(0, -120)
      await page.keyboard.up('Control')
      await page.waitForFunction(scale => window.hubTest.app().canvas.ds.scale !== scale, beforeZoom.scale)
      const afterZoom = await read()
      assert.deepEqual(afterZoom.tops, beforeZoom.tops)
      assert.deepEqual(afterZoom.heights, beforeZoom.heights)

      // Move below both nodes onto the workflow and use an unmodified wheel.
      await page.mouse.move(1200, 850)
      assert.equal(await page.evaluate(() => window.hubTest.wheelHandlerCount()), 0)
      await page.mouse.wheel(0, 120)
      await page.waitForFunction(scale => window.hubTest.app().canvas.ds.scale !== scale, afterZoom.scale)
      assert.deepEqual((await read()).tops, beforeZoom.tops)

      // Check capture separately from the workflow's own handling of modified or horizontal input.
      async function reachesCanvasAncestor(id, gestures) {
        return page.evaluate(([id, gestures]) => {
          const root = window.hubTest.element(id)
          const card = root.querySelector('.cdh-card')
          return gestures.every(gesture => {
            let reached = false
            const mark = event => { reached = true; event.stopPropagation() }
            document.body.addEventListener('wheel', mark, true)
            card.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 80, ...gesture }))
            document.body.removeEventListener('wheel', mark, true)
            return reached
          })
        }, [id, gestures])
      }
      await hoverCard(b)
      assert.ok(await reachesCanvasAncestor(b, [{ shiftKey: true }, { altKey: true }, { metaKey: true },
        { deltaX: 100, deltaY: 0 }, { deltaX: 100, deltaY: 30 }]))
      assert.equal(await page.evaluate(() => window.hubTest.wheelHandlerCount()), 1)
      await page.evaluate(id => window.hubTest.app().graph.remove(window.hubTest.app().graph.getNodeById(id)), b)
      assert.equal(await page.evaluate(() => window.hubTest.wheelHandlerCount()), 0)

      await page.getByRole('searchbox', { name: 'Search models' }).fill('model-12.')
      await waitForCards(page, a, 1)
      await hoverCard(a)
      assert.ok(await reachesCanvasAncestor(a, [{}]), 'A gallery that fits must pass the wheel through')
    } finally { await context.close() }
  })

  test(label + ' sets card previews from a selected file and the latest generation', async () => {
    const { page, context } = await startEditor(vue, newState())
    try {
      const calls = []
      await page.route('**/localckptgallery/set_preview?*', async route => {
        const query = new URL(route.request().url()).searchParams
        const source = query.get('source')
        calls.push([query.get('ckpt_name'), source, route.request().postDataBuffer()?.length])
        await route.fulfill({ json: { preview_url: '/hub-test-preview.png?v=' + calls.length,
          preview_type: 'image', filename: source === 'latest' ? 'SavedOutput.png' : '' } })
      })
      const id = await addHub(page, 3)
      const card = page.locator('.cdh-card').nth(1)
      const ckpt = await card.getAttribute('data-ckpt')
      const before = await promptInputs(page, id)
      await card.getByRole('button', {name: /Preview and model info/}).press('Enter')
      const picker = page.waitForEvent('filechooser')
      await card.getByRole('button', {name: /Choose image from computer/}).click()
      const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAOb0F1EAAAAASUVORK5CYII=', 'base64')
      await (await picker).setFiles({name: 'Picked.png', mimeType: 'image/png', buffer: bytes})
      await page.waitForFunction(() => document.querySelector('.cdh-status').textContent.includes('Picked.png'))
      await card.getByRole('button', {name: /Use latest generated image/}).press('Enter')
      await page.waitForFunction(() => document.querySelector('.cdh-status').textContent.includes('SavedOutput.png'))
      assert.deepEqual(calls.map(c => c.slice(0, 2)), [[ckpt, 'file'], [ckpt, 'latest']])
      assert.equal(calls[0][2], bytes.length)
      assert.match(await card.locator('img').getAttribute('src'), /v=2$/)
      assert.deepEqual(await promptInputs(page, id), before)
    } finally { await context.close() }
  })

  test(label + ' packs mixed previews, keeps missing media compact and restores a synced thumbnail', async () => {
    const { page, context } = await startEditor(vue, newState())
    try {
      const previews = ['portrait', '', 'panorama', 'broken', 'bad-video', '', '', '', '', 'panorama']
      const models = previews.map((preview, i) => ({
        name: 'model-' + i + '.safetensors', preview_type: preview === 'bad-video' ? 'video' : 'image',
        preview_url: preview ? '/test-media/' + preview : ''
      }))
      await page.route('**/localckptgallery/get_checkpoints?*', route => route.fulfill({json: {
        checkpoints: models, current_page: 1, total_pages: 1, folders: []
      }}))
      await page.route('**/test-media/*', route => {
        const file = route.request().url().split('/').pop()
        if (file === 'bad-video') return route.fulfill({status: 404, body: ''})
        if (file === 'broken') return route.fulfill({contentType: 'image/png', body: 'invalid PNG'})
        const height = file === 'portrait' ? 150 : 30
        return route.fulfill({contentType: 'image/svg+xml', body:
          '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="' + height + '"><rect width="100%" height="100%" fill="teal"/></svg>'})
      })
      const id = await addHub(page, models.length)
      await page.waitForFunction(() => document.querySelectorAll('.cdh-no-preview').length === 7 &&
        [...document.querySelectorAll('img.cdh-media')].every(img => img.naturalWidth))
      const card = i => page.locator('.cdh-card').nth(i)
      for (const i of [1, 3, 4]) {
        const el = card(i)
        assert.equal(await el.locator('.cdh-no-preview').getAttribute('aria-label'), i === 1 ? 'No preview' : 'Preview unavailable')
        assert.ok(await el.evaluate(card => card.offsetHeight < 80))
        assert.equal(await el.locator('img,video').count(), 0)
      }

      for (const width of [820, 500, 1200]) {
        await page.evaluate(([id, width]) => window.hubTest.app().graph.getNodeById(id).setSize([width, 650]), [id, width])
        await page.waitForFunction(([id, width]) => {
          const root = window.hubTest.element(id)
          if (root.clientWidth > width || root.clientWidth < width - 70) return false
          const cards = [...root.querySelectorAll('.cdh-card')]
          const columns = new Map()
          for (const card of cards) {
            const x = card.offsetLeft
            const previous = columns.get(x)
            if (previous) {
              const gap = card.offsetTop - previous.offsetTop - previous.offsetHeight
              if (gap < 9 || gap > 15) return false
            }
            columns.set(x, card)
          }
          return columns.size >= 2 && cards[3].offsetTop < cards[0].offsetTop + cards[0].offsetHeight
        }, [id, width])
      }
      await selectCard(page, id, models[3].name)
      await page.route('**/localckptgallery/sync_civitai', route => route.fulfill({json: {
        metadata: {preview_type: 'image', preview_url: '/test-media/panorama',
          civitai: {model: 'Sick Ollie', version: 'BF16', image: {width: 120, height: 30, steps: '14'}}}
      }}))
      await card(3).locator('.cdh-sync').press('Enter')
      await page.waitForFunction(() => document.querySelector('.cdh-card.selected img')?.naturalWidth > 0)
      assert.equal(await card(3).locator('.cdh-no-preview').count(), 0)
      await card(3).getByRole('button', {name: /Preview and model info/}).press('Enter')
      assert.deepEqual(await card(3).locator('dd').allTextContents(), ['Sick Ollie', 'BF16', '120 × 30', '14'])
      assert.equal(JSON.parse((await promptInputs(page, id)).selection_data).ckpt, models[3].name)
    } finally { await context.close() }
  })

  test(label + ' keeps manually dragged dimensions and position across gallery updates and workflow reloads', async () => {
    const state = newState()
    state.presets = { Portrait: { ckpt: bundled } }
    const { page, context } = await startEditor(vue, state)
    try {
      const id = await addHub(page, 3)
      const geometry = () => page.evaluate(async id => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        const node = window.hubTest.app().graph.getNodeById(id)
        const { width, height } = window.hubTest.element(id).getBoundingClientRect()
        return { size: Array.from(node.size), pos: Array.from(node.pos), widget: [width, height] }
      }, id)
      const before = await geometry()
      const [x, y] = await page.evaluate(([id, vue]) => {
        if (vue) {
          const handle = document.querySelector('.lg-node[data-node-id="' + id + '"] .cursor-se-resize')
          const rect = handle.getBoundingClientRect()
          return [rect.x + rect.width / 2, rect.y + rect.height / 2]
        }
        const { graph, canvas } = window.hubTest.app()
        const node = graph.getNodeById(id)
        const [cx, cy] = canvas.convertOffsetToCanvas([node.pos[0] + node.size[0], node.pos[1] + node.size[1]])
        const rect = canvas.canvas.getBoundingClientRect()
        return [rect.x + cx - 3, rect.y + cy - 3]
      }, [id, vue])
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x + 100, y - 100, { steps: 8 })
      await page.mouse.up()
      const chosen = await geometry()
      assert.ok(chosen.size[0] > before.size[0] + 50 && chosen.size[1] < before.size[1] - 50)
      assert.deepEqual(chosen.pos, before.pos)

      async function roundtrip(open) {
        const workflow = await page.evaluate(async () => (await window.hubTest.app().graphToPrompt()).workflow)
        const saved = workflow.nodes.find(node => String(node.id) === String(id))
        assert.deepEqual(saved.size, chosen.size)
        assert.deepEqual(saved.pos, chosen.pos)
        await page.evaluate(data => window.hubTest.app().loadGraphData(data), workflow)
        await page.waitForFunction(id => !window.hubTest.element(id).inert, id)
        if (open) await waitForCards(page, id, 3)
        assert.equal(await page.locator('.cdh-toggle').getAttribute('aria-expanded'), String(open))
        assert.deepEqual(await geometry(), chosen)
      }
      await roundtrip(true)
      assert.equal(await page.getByRole("dialog").count(), 0)
      await selectCard(page, id, bundled)
      await changeFolder(page, id, 'B')
      await waitForCards(page, id, 1)
      assert.deepEqual(await geometry(), chosen)
      await page.locator('.cdh-toggle').click()
      await page.getByRole('tab', {name: 'Presets'}).click()
      await page.getByRole('button', {name: 'Portrait', exact: true}).waitFor()
      await page.getByRole('button', {name: 'Save as…'}).click()
      assert.deepEqual(await geometry(), chosen)
      await roundtrip(false)
      await page.locator('.cdh-toggle').click()
      await waitForCards(page, id, 1)
      assert.deepEqual(await geometry(), chosen)
    } finally { await context.close() }
  })

  test(label + ' saves and restores each model, including identically named files in separate categories', async () => {
    const state = newState()
    const { page, context } = await startEditor(vue, state)
    try {
      const a = await addHub(page, 3)
      assert.equal(state.writes, 0, 'Initialization must not write user defaults')
      await page.waitForFunction(([id, vue]) => window.hubTest.element(id).isConnected &&
        Boolean(document.querySelector('.lg-node[data-node-id="' + id + '"]')) === vue, [a, vue])
      assert.equal(JSON.parse((await promptInputs(page, a)).selection_data).vae.vae_name, options.vae_files[0])
      await page.locator('.cdh-card[data-ckpt="' + second + '"] .cdh-name').click()
      const b = await addHub(page, 3)
      await Promise.all([
        page.waitForResponse(response => response.url().endsWith('/localckptgallery/set_ui_state') &&
          response.request().postDataJSON()?.state?.selected_ckpt === bundled),
        selectCard(page, b, bundled)
      ])
      assert.ok(await page.evaluate(id => ['.cdh-clip1', '.cdh-clip2', '.cdh-vae', '.cdh-dtype']
        .every(selector => window.hubTest.element(id).querySelector(selector).disabled), b))
      const workflow = await page.evaluate(async () => (await window.hubTest.app().graphToPrompt()).workflow)
      assert.deepEqual(await Promise.all([a, b].map(async id => JSON.parse((await promptInputs(page, id)).selection_data).ckpt)), [second, bundled])
      const writesBefore = state.writes
      await page.evaluate(workflow => window.hubTest.app().loadGraphData(workflow), workflow)
      await Promise.all([a, b].map(id => waitForCards(page, id, 3)))
      assert.deepEqual(await Promise.all([a, b].map(async id => JSON.parse((await promptInputs(page, id)).selection_data).ckpt)), [second, bundled])
      assert.equal(state.writes, writesBefore, 'Restoring a workflow must not overwrite user defaults')
      assert.ok(!('cdh_gallery' in await promptInputs(page, b)), 'The gallery itself is a display-only widget')

      // Some older workflows only have the widget sequence, including the former gallery widget.
      const legacy = workflow.nodes.find(n => String(n.id) === String(a))
      delete legacy.properties.__cdh
      delete legacy.widgets_values_named
      const selection = {
        ckpt: first, weight_dtype: 'fp8_e4m3fn',
        clip: { type: 'flux', device: 'cpu', clip_name_1: 'clip_l.safetensors', clip_name_2: 'None' },
        vae: { vae_name: 'pixel_space' }
      }
      legacy.widgets_values = [JSON.stringify(selection), '']
      await page.evaluate(workflow => window.hubTest.app().loadGraphData(workflow), workflow)
      await waitForCards(page, a, 3)
      assert.deepEqual(JSON.parse((await promptInputs(page, a)).selection_data), selection)
      assert.equal(await page.evaluate(id => window.hubTest.element(id).querySelector('.cdh-vae').disabled, a), false)
      assert.equal(await page.evaluate(id => window.hubTest.app().graph.getNodeById(id).widgets
        .filter(widget => widget.name === 'selection_data').length, a), 1)
      await page.evaluate(() => window.hubTest.app().graph.clear())
      assert.equal(await page.evaluate(() => window.hubTest.handlerCount()), 0)
    } finally { await context.close() }
  })

  test(label + ' fits its controls at narrow and wide sizes and applies a preset from the keyboard', async () => {
    const state = newState()
    state.presets = { Portrait: { ckpt: bundled } }
    const { page, context } = await startEditor(vue, state)
    try {
      const id = await addHub(page, 3)
      await page.waitForFunction(id => window.hubTest.element(id).querySelector('img.cdh-media')?.naturalWidth > 0, id)
      for (const width of [420, 820, 1440]) {
        await page.evaluate(([id, width]) => {
          const app = window.hubTest.app()
          app.graph.getNodeById(id).setSize([width, 740])
          app.canvas.setDirty(true, true)
        }, [id, width])
        await page.waitForFunction(([id, width]) => {
          const widget = window.hubTest.element(id)
          return widget.clientWidth <= width && widget.clientWidth > width - 70
        }, [id, width])
        const issues = await page.evaluate(id => {
          const root = window.hubTest.element(id)
          const body = root.querySelector('.cdh-root').getBoundingClientRect()
          const controls = [...root.querySelectorAll('button,select,a[href]')].filter(el => el.offsetWidth)
          const rects = controls.map(el => el.getBoundingClientRect())
          return controls.filter((el, i) => {
            const a = rects[i]
            return a.left < body.left || a.right > body.right || rects.slice(i + 1).some(b =>
              Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
              Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1)
          }).map(el => el.className)
        }, id)
        assert.deepEqual(issues, [], 'Controls should stay inside the node without overlapping at width ' + width)
      }
      const models = page.getByRole('tab', { name: 'Models', exact: true })
      const presets = page.getByRole('tab', { name: 'Presets', exact: true })
      await models.focus()
      await models.press('ArrowRight')
      assert.equal(await presets.getAttribute('aria-selected'), 'true')
      const portrait = page.getByRole('button', { name: 'Portrait', exact: true })
      await portrait.press('Enter')
      assert.equal(await models.getAttribute('aria-selected'), 'true')
      assert.equal(JSON.parse((await promptInputs(page, id)).selection_data).ckpt, bundled)
    } finally { await context.close() }
  })

  test(label + ' overrides a bundled CLIP, remembers the choice and restores the embedded encoders', async () => {
    const state = newState()
    state.gallery = [{name: bundled, layout: {family: 'Flux', clip: true, vae: true}},
      {name: first, layout: {family: 'Flux', clip: false, vae: false}}]
    state.options = {...options, clip_files: ['clip_l.safetensors', 't5xxl_fp16.safetensors', 'custom-t5.safetensors']}
    const {page, context} = await startEditor(vue, state)
    try {
      const id = await addHub(page, 2)
      const toggle = page.getByRole('checkbox', {name: 'Use external CLIP'})
      const clip2 = page.locator('.cdh-clip2')
      await selectCard(page, id, bundled)
      assert.equal(await toggle.isChecked(), false)
      await toggle.press('Space')
      assert.equal(await page.locator('.cdh-cliptype').inputValue(), 'flux')
      assert.equal(await clip2.inputValue(), 't5xxl_fp16.safetensors')
      assert.equal(await page.locator('.cdh-vae').isVisible(), false)
      assert.match(await page.locator('.cdh-loader-hint').innerText(), /embedded VAE/)
      await clip2.selectOption('custom-t5.safetensors')
      const selection = JSON.parse((await promptInputs(page, id)).selection_data)
      assert.equal(selection.clip.external, true)
      assert.equal(selection.clip.clip_name_2, 'custom-t5.safetensors')
      const workflow = await page.evaluate(async () => (await window.hubTest.app().graphToPrompt()).workflow)
      await selectCard(page, id, first)
      assert.equal(await toggle.isVisible(), false)
      await selectCard(page, id, bundled)
      assert.equal(await toggle.isChecked(), true)
      assert.equal(await clip2.inputValue(), 'custom-t5.safetensors')
      await toggle.uncheck()
      assert.equal(await clip2.isVisible(), false)
      assert.equal(JSON.parse((await promptInputs(page, id)).selection_data).clip.external, false)
      await selectCard(page, id, first)
      await selectCard(page, id, bundled)
      assert.equal(await toggle.isChecked(), false)
      await page.evaluate(workflow => window.hubTest.app().loadGraphData(workflow), workflow)
      await waitForCards(page, id, 2)
      assert.equal(await toggle.isChecked(), true)
      assert.equal(await clip2.inputValue(), 'custom-t5.safetensors')
      await page.locator('.cdh-auto').click()
      assert.equal(await toggle.isChecked(), false)
      state.presets = { External: selection }
      await page.getByRole('tab', {name: 'Presets'}).click()
      await page.getByRole('button', {name: 'External', exact: true}).click()
      assert.equal(await toggle.isChecked(), true)
      assert.equal(await clip2.inputValue(), 'custom-t5.safetensors')
    } finally { await context.close() }
  })

  test(label + ' chooses an external VAE independently and restores it from workflows and presets', async () => {
    const state = newState()
    state.gallery = [{ name: bundled, layout: { family: 'Flux', clip: true, vae: true } },
      { name: first, layout: { family: 'Flux', clip: false, vae: false } }]
    state.options = { ...options, vae_files: ['ae.safetensors', 'custom.safetensors'],
      clip_files: ['clip_l.safetensors', 't5xxl_fp16.safetensors'] }
    const { page, context } = await startEditor(vue, state)
    try {
      const id = await addHub(page, 2)
      const vaeToggle = page.getByRole('checkbox', { name: 'Use external VAE' })
      const clipToggle = page.getByRole('checkbox', { name: 'Use external CLIP' })
      const vae = page.locator('.cdh-vae')
      const selection = async () => JSON.parse((await promptInputs(page, id)).selection_data)
      await selectCard(page, id, bundled)
      assert.equal(await vaeToggle.isChecked(), false)
      await vaeToggle.press('Space')
      assert.equal(await clipToggle.isChecked(), false)
      assert.equal(await page.locator('.cdh-clip1').isVisible(), false)
      assert.equal(await vae.inputValue(), 'ae.safetensors')
      assert.match(await page.locator('.cdh-loader-hint').innerText(), /embedded text encoder/)
      await vae.selectOption('custom.safetensors')
      const vaeOnly = await selection()
      assert.deepEqual(vaeOnly.vae, { external: true, vae_name: 'custom.safetensors' })
      await selectCard(page, id, first)
      assert.equal(await vaeToggle.isVisible(), false)
      await selectCard(page, id, bundled)
      assert.equal(await vaeToggle.isChecked(), true)
      assert.equal(await vae.inputValue(), 'custom.safetensors')
      await clipToggle.check()
      const both = await selection()
      assert.equal(both.clip.external, true)
      assert.deepEqual(both.vae, vaeOnly.vae)
      const workflow = await page.evaluate(async () => (await window.hubTest.app().graphToPrompt()).workflow)
      await vaeToggle.uncheck()
      assert.equal(await vae.isVisible(), false)
      assert.equal(await clipToggle.isChecked(), true)
      assert.match(await page.locator('.cdh-loader-hint').innerText(), /embedded VAE/)
      await page.evaluate(data => window.hubTest.app().loadGraphData(data), workflow)
      await waitForCards(page, id, 2)
      assert.equal(await clipToggle.isChecked(), true)
      assert.equal(await vaeToggle.isChecked(), true)
      assert.equal(await vae.inputValue(), 'custom.safetensors')
      await page.locator('.cdh-auto').click()
      assert.equal(await vaeToggle.isChecked(), false)
      assert.equal(await clipToggle.isChecked(), false)
      state.presets = { Decoder: vaeOnly }
      await page.getByRole('tab', { name: 'Presets' }).click()
      await page.getByRole('button', { name: 'Decoder', exact: true }).click()
      assert.equal(await clipToggle.isChecked(), false)
      assert.equal(await vaeToggle.isChecked(), true)
      assert.equal(await vae.inputValue(), 'custom.safetensors')
    } finally { await context.close() }
  })

  test(label + ' uses the file layout across folders and allows re-detecting a saved setup', async () => {
    const pony = 'Pony/custom.safetensors', split = '/checkpoints/random.safetensors', unknown = 'unknown.safetensors'
    const state = newState()
    state.gallery = [
      {name: pony, layout: {family: 'SDXL', clip: true, vae: true}},
      {name: split, layout: {family: 'Flux2Klein4B', clip: false, vae: false}},
      {name: unknown, layout: {family: '', clip: false, vae: false}},
      {name: 'new_arch_fp16.safetensors', layout: {family: 'NewArchitecture', clip: false, vae: false}}
    ]
    state.options = {...options, clip_types: ['flux2', 'sdxl', 'flux'], clip_files: ['qwen_3_4b.safetensors'],
      vae_files: ['flux2-vae.safetensors'],
      workflow_recipes: {'new_arch_bf16.safetensors': [
        ['flux2', ['uninstalled.safetensors'], 'other-vae.safetensors'],
        ['flux2', ['qwen_3_4b_bf16.safetensors'], 'flux2-vae.safetensors']
      ]}}
    const {page, context} = await startEditor(vue, state)
    try {
      const id = await addHub(page, 4)
      await selectCard(page, id, pony)
      assert.match(await page.locator('.cdh-bundled-info').innerText(), /SDXL/)
      assert.equal(await page.locator('.cdh-cliptype').isVisible(), false)
      assert.equal(JSON.parse((await promptInputs(page, id)).selection_data).auto_components, true)
      await selectCard(page, id, split)
      assert.equal(await page.locator('.cdh-cliptype').inputValue(), 'flux2')
      assert.equal(await page.locator('.cdh-clip1').inputValue(), 'qwen_3_4b.safetensors')
      assert.equal(await page.locator('.cdh-vae').inputValue(), 'flux2-vae.safetensors')
      await page.locator('.cdh-cliptype').selectOption('flux')
      await page.locator('.cdh-auto').click()
      assert.equal(await page.locator('.cdh-cliptype').inputValue(), 'flux2')
      await selectCard(page, id, unknown)
      assert.equal(await page.locator('.cdh-cliptype').inputValue(), '')
      assert.equal(await page.locator('.cdh-vae').inputValue(), '')
      await selectCard(page, id, 'new_arch_fp16.safetensors')
      assert.equal(await page.locator('.cdh-clip1').inputValue(), 'qwen_3_4b.safetensors')
      assert.equal(await page.locator('.cdh-vae').inputValue(), 'flux2-vae.safetensors')
    } finally { await context.close() }
  })

  test(label + ' matches installed components and keeps model memory separate from workflow settings', async () => {
    const z = 'Z image Turbo/z_image_turbo_bf16.safetensors'
    const klein = 'Flux.2-Klein-4B/flux2Klein_4b.safetensors'
    const hd = 'HiDream-I1/hidream_i1_full.safetensors'
    const sd = 'sd3.5_large.safetensors'
    const qwen = 'A/qwen_3_4b.safetensors'
    const state = newState()
    state.gallery = [z, klein, hd, sd].map(name => ({ name }))
    state.options = { ...options, clip_types: ['lumina2', 'flux2', 'sd3', 'hidream'],
      clip_files: [qwen, 'B/qwen_3_4b.safetensors', 'clip_l_hidream.safetensors', 'clip_g_hidream.safetensors',
        't5xxl_fp16.safetensors', 'llama_3.1_8b_instruct_fp8_scaled.safetensors', 'clip_l.safetensors', 'clip_g.safetensors'],
      vae_files: ['ae.safetensors', 'alternate.safetensors'], multi_clip_counts: { sd3: 3, hidream: 4 } }
    const { page, context } = await startEditor(vue, state)
    try {
      const id = await addHub(page, 4)
      const field = name => page.locator('.cdh-' + name)
      await selectCard(page, id, z)
      assert.equal(await field('cliptype').inputValue(), 'lumina2')
      assert.equal(await field('clip1').inputValue(), qwen)
      assert.equal(await field('vae').inputValue(), 'ae.safetensors')
      assert.equal(await field('clip1').locator('optgroup option').count(), 2)
      await field('clip1').selectOption(qwen)
      await field('vae').selectOption('alternate.safetensors')
      const workflow = await page.evaluate(async () => (await window.hubTest.app().graphToPrompt()).workflow)

      await selectCard(page, id, klein)
      assert.equal(await field('cliptype').inputValue(), 'flux2')
      assert.equal(await field('vae').inputValue(), '')
      assert.match(await field('loader-hint').innerText(), /Missing FLUX.2 VAE/)
      await selectCard(page, id, z)
      assert.equal(await field('clip1').inputValue(), qwen)
      assert.equal(await field('vae').inputValue(), 'alternate.safetensors')

      await selectCard(page, id, hd)
      assert.equal(await field('clip4').inputValue(), 'llama_3.1_8b_instruct_fp8_scaled.safetensors')
      assert.equal(await field('device').isDisabled(), true)
      const four = JSON.parse((await promptInputs(page, id)).selection_data)
      assert.equal(four.clip.clip_name_3, 't5xxl_fp16.safetensors')
      assert.equal(four.clip.clip_name_4, await field('clip4').inputValue())
      await selectCard(page, id, sd)
      assert.equal(await field('clip3').isVisible(), true)
      assert.equal(await field('clip4').isVisible(), false)
      assert.equal(await field('clip1').inputValue(), 'clip_l.safetensors')

      await selectCard(page, id, z)
      await Promise.all([
        page.waitForResponse(r => r.url().endsWith('/localckptgallery/set_ui_state') &&
          r.request().postDataJSON().state.selected_ckpt === z &&
          r.request().postDataJSON().state.vae.vae_name === 'ae.safetensors'),
        field('vae').selectOption('ae.safetensors')
      ])
      const writes = state.writes
      await page.evaluate(data => window.hubTest.app().loadGraphData(data), workflow)
      await waitForCards(page, id, 4)
      assert.equal(await field('vae').inputValue(), 'alternate.safetensors')
      assert.equal(state.writes, writes)
      await selectCard(page, id, hd)
      assert.equal(await field('clip4').isVisible(), true)
    } finally { await context.close() }

    const reopened = await startEditor(vue, state)
    try {
      const id = await addHub(reopened.page, 4)
      await selectCard(reopened.page, id, z)
      assert.equal(await reopened.page.locator('.cdh-clip1').inputValue(), qwen)
      assert.equal(await reopened.page.locator('.cdh-vae').inputValue(), 'ae.safetensors')
    } finally { await reopened.context.close() }
  })

  test(label + ' preserves loader settings and displays the suffix of a long variant name', async () => {
    const { page, context } = await startEditor(vue, newState())
    try {
      const id = await addHub(page, 3)
      await page.locator('.cdh-dtype').selectOption('fp8_e4m3fn')
      await page.locator('.cdh-device').selectOption('cpu')
      await page.locator('.cdh-clip1').selectOption('clip_l.safetensors')
      await selectCard(page, id, second)
      const original = (await promptInputs(page, id)).selection_data
      await selectCard(page, id, bundled)
      assert.equal(await page.locator('.cdh-bundled-info').isVisible(), true)
      for (const selector of ['.cdh-dtype', '.cdh-cliptype', '.cdh-device', '.cdh-clip1', '.cdh-clip2', '.cdh-vae']) {
        assert.equal(await page.locator(selector).isVisible(), false)
      }
      await selectCard(page, id, second)
      assert.equal((await promptInputs(page, id)).selection_data, original)
      assert.equal(await page.locator('.cdh-bundled-info').isVisible(), false)
      const filename = 'StudioPortrait_'.repeat(9) + 'dev_fp8_v2.safetensors'
      const searches = []
      await page.route('**/localckptgallery/get_checkpoints?*', route => {
        const q = new URL(route.request().url()).searchParams.get('q')
        searches.push(q)
        return route.fulfill({json: { checkpoints: [{name: 'Studio/' + filename, model_name: filename}],
          folders: ['Studio'], current_page: 1, total_pages: 1 }})
      })
      const search = page.getByRole('searchbox', { name: 'Search models' })
      await search.fill('de')
      await search.fill('dev')
      await search.fill('dev fp8')
      await waitForCards(page, id, 1)
      assert.deepEqual(searches, ['dev fp8'])
      const name = page.locator('.cdh-name')
      assert.equal(await name.getAttribute('title'), 'Studio/' + filename)
      assert.equal(await name.textContent(), filename)
      assert.ok(await name.evaluate(el => {
        const head = el.firstElementChild.getBoundingClientRect()
        const tail = el.lastElementChild.getBoundingClientRect()
        const text = el.querySelector('bdi').firstChild
        const range = document.createRange()
        range.setStart(text, text.length - 'fp8_v2.safetensors'.length)
        range.setEnd(text, text.length)
        const variant = range.getBoundingClientRect()
        return tail.top >= head.bottom - 1 && variant.left >= tail.left - 1 && variant.right <= tail.right + 1
      }), 'The distinguishing suffix must actually fit on the second line')
      assert.equal((await promptInputs(page, id)).selection_data, original)
    } finally { await context.close() }
  })

  test(label + ' saves a preset under another name or replaces it only after confirmation', async () => {
    const state = newState()
    state.presets = { Portrait: { ckpt: bundled } }
    const { page, context } = await startEditor(vue, state)
    try {
      const id = await addHub(page, 3)
      await selectCard(page, id, first)
      await page.locator('.cdh-vae').selectOption('pixel_space')
      const selection = JSON.parse((await promptInputs(page, id)).selection_data)
      const writes = []
      await page.route('**/localckptgallery/save_preset', route => {
        const { name, data, replace } = route.request().postDataJSON()
        const existing = state.presets[name]
        if (existing && JSON.stringify(replace) !== JSON.stringify(existing)) {
          return route.fulfill({status: 409, json: {message: 'Name exists', existing}})
        }
        state.presets[name] = data
        writes.push(name)
        return route.fulfill({json: {presets: state.presets}})
      })
      await page.getByRole('tab', {name: 'Presets'}).click()
      const press = label => page.getByRole('button', {name: label, exact: true}).press('Enter')
      const name = page.getByRole('textbox', {name: 'Preset name'})
      async function tryDuplicate() {
        await press('Save as…')
        await name.fill('Portrait')
        await press('Save')
        await page.getByRole('button', {name: 'Choose another name'}).waitFor()
      }
      await tryDuplicate()
      assert.deepEqual(writes, [])
      await press('Cancel')
      await tryDuplicate()
      await press('Choose another name')
      await name.fill('Portrait copy')
      await press('Save')
      await page.getByRole('button', {name: 'Portrait copy', exact: true}).waitFor()
      assert.deepEqual(writes, ['Portrait copy'])
      assert.deepEqual(state.presets.Portrait, {ckpt: bundled})
      await tryDuplicate()
      await press('Replace')
      await page.locator('.cdh-save-form').waitFor({state: 'hidden'})
      assert.deepEqual(writes, ['Portrait copy', 'Portrait'])
      assert.deepEqual(state.presets.Portrait, selection)
    } finally { await context.close() }
  })

  test(label + ' opens a saved collapsed gallery and discards stale filter responses', async () => {
    const state = newState({ gallery_on: false })
    const { page, context } = await startEditor(vue, state)
    let release
    try {
      const id = await addHub(page, 0)
      await page.waitForFunction(id => window.hubTest.element(id).querySelector('.cdh-toggle').textContent.includes('OFF'), id)
      await page.evaluate(id => window.hubTest.element(id).querySelector('.cdh-toggle').click(), id)
      await waitForCards(page, id, 3)
      const other = await addHub(page, 3)
      await page.waitForFunction(() => [...document.styleSheets].filter(sheet => sheet.href?.endsWith('/hub.css')).length === 1)
      state.holdFirstFolder = new Promise(resolve => { release = resolve })
      const earlier = page.waitForRequest(r => new URL(r.url()).searchParams.get('folder') === 'A')
      await changeFolder(page, id, 'A')
      await earlier
      await changeFolder(page, other, '/checkpoints/B')
      await waitForCards(page, other, 1)
      await changeFolder(page, id, 'B')
      release()
      await page.waitForFunction(id => {
        const cards = [...window.hubTest.element(id).querySelectorAll('.cdh-card')]
        return cards.length === 1 && cards[0].dataset.ckpt === 'B/model.safetensors'
      }, id)
      assert.equal(await page.evaluate(id => window.hubTest.element(id).querySelector('.cdh-card').dataset.ckpt, other), bundled)
      assert.ok(state.folders.includes('B'), 'The second filter must make its own request')
    } finally { release?.(); await context.close() }
  })
}


test('Changing a search cancels the old query and clearing it keeps the other filters', async () => {
  const state = newState()
  const { page, context } = await startEditor(false, state)
  let release
  const hold = new Promise(resolve => { release = resolve })
  try {
    const id = await addHub(page, 3)
    await changeFolder(page, id, 'B')
    await waitForCards(page, id, 1)
    const requests = []
    await page.route('**/localckptgallery/get_checkpoints?*', async route => {
      const params = new URL(route.request().url()).searchParams
      const q = params.get('q')
      requests.push([q, params.get('folder'), params.get('favorites_only')])
      if (q === 'slow') await hold
      const names = q === 'unknown' ? [] : [q === 'slow' ? first : second]
      return route.fulfill({json: {checkpoints: names.map(name => ({name})),
        folders: ['A', 'B'], current_page: 1, total_pages: 1}})
    })
    await page.getByRole('button', {name: /Favorites/}).click()
    await waitForCards(page, id, 1)
    const search = page.getByRole('searchbox', {name: 'Search models'})
    const old = page.waitForRequest(r => new URL(r.url()).searchParams.get('q') === 'slow')
    await search.fill('slow')
    await old
    await search.fill('unknown')
    await page.locator('.cdh-empty').waitFor()
    release()
    await search.fill('')
    await waitForCards(page, id, 1)
    assert.equal(await page.locator('.cdh-card').getAttribute('data-ckpt'), second)
    assert.deepEqual(requests, ['', 'slow', 'unknown', ''].map(q => [q, 'B', '1']))
  } finally { release(); await context.close() }
})

test('Gallery retries an interrupted second page without losing or duplicating cards', async () => {
  const { page, context } = await startEditor(false, newState())
  const requests = []
  try {
    await page.route('**/localckptgallery/get_checkpoints?*', route => {
      const number = Number(new URL(route.request().url()).searchParams.get('page'))
      requests.push(number)
      if (number === 2 && requests.length === 2) return route.fulfill({ status: 503 })
      const names = number === 1 ? [first] : [first, second]
      return route.fulfill({ json: {
        checkpoints: names.map(name => ({ name })), folders: [],
        current_page: number, total_pages: 2
      } })
    })
    const id = await addHub(page, 0)
    const retry = page.getByRole('button', { name: 'Retry', exact: true })
    await page.evaluate(() => {
      const canvas = window.hubTest.app().canvas
      canvas.ds.offset = [0, -450]
      canvas.setDirty(true, true)
    })
    await retry.click()
    await waitForCards(page, id, 2)
    assert.deepEqual(requests, [1, 2, 2])
    assert.deepEqual(await page.evaluate(id => [...window.hubTest.element(id).querySelectorAll('.cdh-card')]
      .map(card => card.dataset.ckpt), id), [first, second])
  } finally { await context.close() }
})

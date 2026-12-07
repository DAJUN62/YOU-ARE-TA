const { cloud } = require('../../utils/cloud')
const store = require('../../utils/store')
const chat = require('../../utils/chat')
const recall = require('../../utils/recall')
const toneRouter = require('../../utils/tone')
const slang = require('../../utils/slang')

function pad(n) {
    return n < 10 ? '0' + n : '' + n
}

function sameDay(a, b) {
    return a.getFullYear() === b.getFullYear() &&
        a.getMonth() === b.getMonth() &&
        a.getDate() === b.getDate()
}

// 当天只显示时分；跨天显示完整年月日，避免"昨天 14:30"被误读成今天。
function formatTime(value) {
    if (!value) return ''
    const date = new Date(value)
    if (isNaN(date.getTime())) return ''
    const hm = pad(date.getHours()) + ':' + pad(date.getMinutes())
    if (sameDay(date, new Date())) return hm
    return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + hm
}

// 日期分隔条：当天不单独标日期（时间已够用），昨天与更早才插入一条分隔。
function dateLabel(value) {
    if (!value) return ''
    const date = new Date(value)
    if (isNaN(date.getTime())) return ''
    const today = new Date()
    if (sameDay(date, today)) return ''
    const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1)
    if (sameDay(date, yesterday)) return '昨天'
    return date.getFullYear() + '年' + (date.getMonth() + 1) + '月' + date.getDate() + '日'
}

const PAGE_SIZE = 30

function describeError(error) {
    if (!error) return '出了点问题，请重试'
    const code = error.code || (error.error && error.error.code) || ''
    const message = error.message || (error.error && error.error.message) || ''
    if (code.indexOf('quota_') === 0) return '额度暂时用完了，稍后再试'
    if (code.indexOf('auth_') === 0) return '连接未授权，请退出后重新进入'
    if (code.indexOf('gateway_') === 0 || code.indexOf('model_') === 0) return '模型暂时不可用，可以点重新生成'
    return message || '出了点问题，请重试'
}

Page({
    data: {
        authState: 'checking',
        ready: false,
        id: null,
        cid: '',
        title: '新对话',
        messages: [],
        input: '',
        busy: false,
        generating: false,
        canStop: false,
        errorText: '',
        memoryCount: 0,
        inputFocused: false,
        scrollTarget: '',
        scrollTopValue: 0,
        loadingOlder: false,
        hasMore: true,
        historyStatus: '',
    },

    onLoad(options) {
        // followBottom：用户是否停留在底部；false 表示正在上滑看历史，此时新消息不强制拉回。
        this.followBottom = true
        this.bottomToggle = false
        this.loadedCid = ''       // 已加载消息的会话 cid，用于识别切换会话
        this.lastOlderLoadAt = 0
        this.setData({
            id: options.id,
            cid: options.cid || '',
            title: options.title ? decodeURIComponent(options.title) : '新对话',
        })
        wx.setNavigationBarTitle({ title: this.data.title })
    },

    onShow() {
        // 重新进入：恢复跟随，由 restore 判断该重载还是仅重新定位。
        this.followBottom = true
        this.lastOlderLoadAt = 0
        this.restore()
    },

    onUnload() {
        this.abortCurrent()
        this.clearBottomChecks()
        this.flushDeltas() // 卸载前把缓冲的流式内容落定，不丢字
    },

    async restore() {
        this.setData({ authState: 'checking' })
        const result = await getApp().ensureSession()
        const session = result && result.data
        const error = result && result.error
        if (error || !session) {
            getApp().resetSession()
            this.setData({ authState: 'signed-out' })
            return
        }
        this.setData({ authState: 'signed-in' })
        // 首屏、或会话已切换（cid 变了）必须重载；仅重进同一会话时重新定位即可。
        // 这样不会停留在旧会话数据/旧滚动位置，也不会为一次重进重复拉取。
        if (!this.data.ready || this.loadedCid !== this.data.cid) {
            await this.load()
        } else {
            this.scrollToLatest(true)
        }
    },

    onSignedIn() {
        getApp().resetSession()
        this.restore()
    },

    // 把数据库行转成页面消息项
    toViewItem(item) {
        const isImage = item.message_type === 'image' && !!item.image_data
        const when = item.created_at || new Date().toISOString()
        return {
            key: 'db' + item.id,
            dbId: item.id, // 保留数据库 id，向上翻页时作为游标
            role: item.role,
            content: item.content,
            messageType: isImage ? 'image' : 'text',
            imageUrl: isImage ? item.image_data : '',
            imageName: isImage ? (item.image_name || '') : '',
            timeText: formatTime(when),
            dateLabel: dateLabel(when),
            pending: false,
        }
    },

    async load() {
        const cid = this.data.cid
        this.loadSeq = (this.loadSeq || 0) + 1
        const seq = this.loadSeq
        // 首屏只取最新一页，避免一次性渲染全部历史；更早的消息由向上滚动按需加载。
        const msgs = await store.listMessagesPage(cid, null, PAGE_SIZE)
        // 取消息期间会话可能已切换，旧结果直接丢弃，避免把 A 会话消息画进 B。
        if (seq !== this.loadSeq || this.data.cid !== cid) return
        if (msgs && msgs.error) {
            this.loadedCid = cid
            this.setData({ messages: [], ready: true, errorText: describeError(msgs.error) })
            return
        }
        // SDK 按 id 倒序返回，反转为时间正序后渲染。
        const rows = (msgs.data || []).slice().reverse()
        const list = rows.map((item) => this.toViewItem(item))
        // 满一页说明可能还有更早的；不足一页则已到头。
        const hasMore = rows.length >= PAGE_SIZE
        this.loadedCid = cid
        // 消息一渲染完就定位到最后一条，不等待记忆/召回上下文。
        // 上下文加载慢或失败都不该拖住"进入会话即停在最新一句"这个核心体验。
        this.setData({
            messages: list,
            ready: true,
            errorText: '',
            hasMore: hasMore,
            historyStatus: hasMore ? '向上滑可看更早的消息' : '',
        }, () => {
            // setData 回调只保证逻辑层数据已更新，视图渲染可能滞后一帧；
            // 用校正定时器在渲染完成后再定位一次，确保真正停在最后一条。
            this.scrollToLatest(true)
        })
        // 上下文并行补齐，失败只影响记忆数与召回，不阻塞消息展示与定位。
        this.loadContext(cid, seq)
    },

    // 异步补齐记忆画像与召回语料：不影响定位，也不改变已渲染的消息列表。
    async loadContext(cid, seq) {
        const results = await Promise.all([
            store.listMemories(),
            store.listRecentMessages(300),
        ])
        if (seq !== this.loadSeq || this.data.cid !== cid) return
        const mem = results[0] || {}
        const all = results[1] || {}
        if (!mem.error) {
            this.memories = mem.data || []
            this.setData({ memoryCount: this.memories.length })
        }
        if (!all.error) {
            this.globalHistory = (all.data || []).slice().reverse()
        }
    },

    // 向上滑到顶部时加载更早一页。用 dbId 游标翻页，加载后把视口恢复到加载前的第一条，避免跳动。
    async loadOlder() {
        if (this.data.loadingOlder || !this.data.hasMore || !this.data.ready) return
        const list = this.data.messages
        if (!list || list.length === 0) return
        const firstItem = list[0]
        if (!firstItem.dbId) return

        this.clearBottomChecks() // 用户主动看历史，取消任何尚未执行的回底校正
        this.setData({ loadingOlder: true, historyStatus: '正在加载更早的消息…' })
        const result = await store.listMessagesPage(this.data.cid, firstItem.dbId, PAGE_SIZE)
        if (result && result.error) {
            this.setData({
                loadingOlder: false,
                historyStatus: '加载失败，向上滑可重试',
                errorText: describeError(result.error),
            })
            return
        }
        const rows = (result && result.data) || []
        const older = rows.slice().reverse().map((item) => this.toViewItem(item))
        const hasMore = rows.length >= PAGE_SIZE
        const nextStatus = hasMore ? '向上滑可看更早的消息' : '已经到最开始了'

        // 关键：用加载前的第一条消息作为重定位锚点。它仍在列表里（变成中间某条），
        // scroll-into-view 到它会让视口回到用户原来看到的位置，不产生跳动。
        this.setData({
            messages: older.concat(list),
            loadingOlder: false,
            hasMore: hasMore,
            historyStatus: nextStatus,
        }, () => {
            if (older.length > 0) {
                this.scrollToAnchor(firstItem.key)
            }
            // 记下时间，防止锚点重定位到顶部时连锁触发下一次加载。
            this.lastOlderLoadAt = Date.now()
        })
    },

    // 滚动到指定消息锚点（仅用于加载更早后保持视口位置，不用于"到最新"）。
    // 只设 scroll-into-view；微信中它优先级高于 scroll-top，不必动 scrollTopValue，
    // 避免先把视图跳到顶部再定位造成闪烁。
    scrollToAnchor(key) {
        this.setData({ scrollTarget: 'msg-' + key })
    },

    // 生成"滚到底部"的 setData 补丁：scroll-top 给超大值，微信会 clamp 到最后一条。
    // 值每次递增，保证重复进入同一会话、连续流式更新都会重新触发滚动。
    bottomPatch() {
        this.bottomSeq = (this.bottomSeq || 0) + 1
        return { scrollTarget: '', scrollTopValue: 1e9 - this.bottomSeq }
    },

    applyBottomScroll() {
        this.setData(this.bottomPatch())
    },

    // 统一的"定位到最后一条消息"入口：首屏、切会话、重进都走这里。
    // 关键：setData 之后视图层的 scroll-view 内容高度要晚一帧才确定，
    // 必须在 nextTick（渲染完成后）再设 scrollTop，否则超大值会被 clamp 到 0，停在顶部。
    scrollToLatest(correct) {
        const list = this.data.messages
        if (!list || list.length === 0) return
        this.followBottom = true
        const apply = () => {
            if (this.followBottom === false) return
            this.applyBottomScroll()
        }
        if (typeof wx.nextTick === 'function') wx.nextTick(apply)
        else setTimeout(apply, 0)
        // 真机上内容高度可能晚几百毫秒才稳定，用多段递进校正兜住：
        // 每次读真实位置，没到底就补滚，一旦确认到底就停止，不打扰用户。
        if (correct) {
            this.clearBottomChecks()
            this.bottomCheckTimers = [60, 180, 400].map(d => this.scheduleBottomCheck(d, apply))
        }
    },

    clearBottomChecks() {
        if (this.bottomCheckTimers) {
            this.bottomCheckTimers.forEach(t => clearTimeout(t))
            this.bottomCheckTimers = null
        }
    },

    // 渲染完成后读真实滚动位置，判断"是否真的停在底部"。
    // 注意：聊天页是 Page，wx.createSelectorQuery() 直接查页面即可；
    // 不能加 .in(this)——那是自定义组件才用的，加了在 Page 里查询会失效。
    scheduleBottomCheck(delay, apply) {
        return setTimeout(() => {
            if (this.followBottom === false || !this.data.ready) return
            if (!this.data.messages || this.data.messages.length === 0) return
            try {
                const query = wx.createSelectorQuery ? wx.createSelectorQuery() : null
                if (!query || !query.select) { apply(); return }
                const node = query.select('#message-list')
                // 同时取节点高度(clientHeight)与滚动信息(scrollTop/scrollHeight)
                node.boundingClientRect()
                node.scrollOffset()
                query.exec((res) => {
                    const rect = res && res[0]
                    const off = res && res[1]
                    if (!rect || !off || typeof off.scrollTop !== 'number' ||
                        typeof off.scrollHeight !== 'number' || typeof rect.height !== 'number') {
                        apply(); return
                    }
                    // 到底标准：scrollTop + 视口高 已接近内容高（允许 8px 误差）
                    const atBottom = (off.scrollTop + rect.height) >= (off.scrollHeight - 8)
                    if (!atBottom) apply()
                })
            } catch (e) {
                // 旧基础库不支持时，退回无条件补滚。
                apply()
            }
        }, delay)
    },

    onScroll(event) {
        // deltaY < 0 表示内容向下移动，即用户正在向上翻看历史：停止自动跟随。
        const delta = event && event.detail ? event.detail.deltaY : 0
        if (typeof delta === 'number' && delta < -1) {
            this.followBottom = false
        }
    },

    onScrollToUpper() {
        // 只有用户主动上滑（followBottom 已为 false）到顶才加载更早。
        // 进入会话时视口初始在顶部会误触发一次 upper，那时 followBottom 仍为 true（scrollToLatest 刚设），
        // 用这个标志挡掉，避免刚进会话就加载历史、把最新消息挤出视口。
        if (this.followBottom !== false) return
        // 刚加载完更早一页的重定位可能再次触及顶部，500ms 内的 upper 事件忽略，避免连锁加载。
        if (this.lastOlderLoadAt && Date.now() - this.lastOlderLoadAt < 500) return
        this.loadOlder()
    },

    onScrollToLower() {
        // 用户滑回底部，恢复跟随新消息。
        this.followBottom = true
        if (this.data.historyStatus === '向上滑可看更早的消息') {
            this.setData({ historyStatus: '' })
        }
    },

    onInput(event) {
        this.setData({ input: event.detail.value })
    },

    // —— 图片消息 ————————————————————————————————————————
    // 单击图片按钮选择；选完压缩、转 base64、落库，全程不依赖服务器合法域名。
    onChooseImage() {
        if (this.data.busy || this.data.generating) return
        wx.chooseMedia({
            count: 1,
            mediaType: ['image'],
            sourceType: ['album', 'camera'],
            sizeType: ['compressed'],
            success: (res) => {
                const file = res && res.tempFiles && res.tempFiles[0]
                if (!file || !file.tempFilePath) return
                this.prepareImage(file.tempFilePath)
            },
            fail: (error) => {
                const msg = error && error.errMsg ? error.errMsg : ''
                if (msg.indexOf('cancel') >= 0) return
                this.setData({ errorText: '没能选到图片，请重试' })
            },
        })
    },

    prepareImage(filePath) {
        // 先压到 1280 长边、质量 60，尽量小；压缩失败就用原图继续，不阻断发送。
        if (typeof wx.compressImage !== 'function') {
            this.readImageAsBase64(filePath)
            return
        }
        wx.compressImage({
            src: filePath,
            quality: 60,
            compressedWidth: 1280,
            compressedHeight: 1280,
            success: (result) => this.readImageAsBase64(
                result && result.tempFilePath ? result.tempFilePath : filePath
            ),
            fail: () => this.readImageAsBase64(filePath),
        })
    },

    readImageAsBase64(filePath) {
        wx.getFileSystemManager().readFile({
            filePath: filePath,
            encoding: 'base64',
            success: (res) => {
                const raw = res && res.data ? res.data : ''
                if (!raw) {
                    this.setData({ errorText: '图片读取失败，请重试' })
                    return
                }
                // 图片走数据库文本字段，单条不宜过大；超限明确拒绝，不静默失败。
                if (raw.length > 1400000) {
                    this.setData({ errorText: '这张图太大了，换一张小一些的再发' })
                    return
                }
                this.sendImage('data:image/jpeg;base64,' + raw)
            },
            fail: () => this.setData({ errorText: '图片读取失败，请重试' }),
        })
    },

    async sendImage(dataUrl) {
        const key = 'u' + Date.now() + Math.floor(Math.random() * 1000)
        this.appendImageMessage(key, dataUrl)
        const saved = await store.addImageMessage(this.data.cid, dataUrl, '')
        if (saved && saved.error) {
            this.setData({ errorText: '图片没能保存到云端，请检查网络' })
            return
        }
        store.updateConversation(this.data.id, { updated_at: new Date().toISOString() })
        wx.showToast({ title: '图片已发送', icon: 'none' })
    },

    appendImageMessage(key, dataUrl) {
        const now = new Date()
        const item = {
            key: key,
            role: 'user',
            content: '',
            messageType: 'image',
            imageUrl: dataUrl,
            imageName: '',
            timeText: formatTime(now),
            dateLabel: dateLabel(now),
            pending: false,
        }
        const patch = { messages: this.data.messages.concat([item]), errorText: '' }
        if (this.followBottom !== false) {
            const bp = this.bottomPatch()
            patch.scrollTarget = bp.scrollTarget
            patch.scrollTopValue = bp.scrollTopValue
        }
        this.setData(patch, () => {
            if (this.followBottom !== false) this.scrollToLatest(true)
        })
    },

    onPreviewImage(event) {
        // 只把序号放进 dataset，不把 base64 再复制一份到事件参数里。
        const index = Number(event.currentTarget.dataset.index)
        const item = this.data.messages[index]
        const src = item && item.imageUrl
        if (!src) return
        wx.previewImage({ current: src, urls: [src] })
    },

    onOpenMemory() {
        wx.navigateTo({ url: '/pages/memory/memory' })
    },

    async onSend() {
        const text = (this.data.input || '').trim()
        if (!text || this.data.busy || this.data.generating) return
        this.setData({ input: '', errorText: '' })
        const key = 'u' + Date.now() + Math.floor(Math.random() * 1000)
        this.appendMessage('user', text, key)
        const saved = await store.addMessage(this.data.cid, 'user', text)
        if (saved.error) {
            this.setData({ errorText: '这条消息没能保存到云端，请检查网络' })
        }
        let userCount = 0
        for (let i = 0; i < this.data.messages.length; i++) {
            if (this.data.messages[i].role === 'user') userCount += 1
        }
        if (userCount === 1) {
            const title = text.length > 18 ? text.slice(0, 18) + '…' : text
            this.setData({ title: title })
            wx.setNavigationBarTitle({ title: title })
            store.updateConversation(this.data.id, { title: title })
        }
        await this.runGeneration(text)
    },

    async onRetry() {
        if (this.data.busy || this.data.generating) return
        const list = this.data.messages
        let text = ''
        for (let i = list.length - 1; i >= 0; i--) {
            if (list[i].role === 'user') {
                text = list[i].content
                break
            }
        }
        if (!text) return
        const trimmed = list.slice()
        while (trimmed.length > 0 && trimmed[trimmed.length - 1].role === 'assistant') trimmed.pop()
        this.setData({ messages: trimmed, errorText: '' })
        await this.runGeneration(text)
    },

    async runGeneration(userText) {
        this.setData({ busy: true, generating: true })
        const key = 'a' + Date.now() + Math.floor(Math.random() * 1000)
        this.appendMessage('assistant', '', key)
        const controller = chat.controllerFor()
        this.controller = controller
        this.setData({ canStop: !!controller })
        let full = ''
        try {
            const model = await chat.resolveModel()
            const history = this.data.messages
                .filter(function (m) {
                    // 图片不进模型上下文：当前是纯文本对话，不能假装 TA 看过图。
                    return (m.role === 'user' || m.role === 'assistant') &&
                        m.messageType !== 'image' && m.content
                })
                .map(function (m) { return { role: m.role, content: m.content } })
            if (history.length > 0 && history[history.length - 1].role === 'user') history.pop()

            const recalled = recall.recall(this.globalHistory || [], userText, 3)
            // 语气每轮按当前消息重算，不靠"记住用户是谁"套固定风格。
            const toneState = toneRouter.route(userText, history, new Date())
            const slangHits = slang.match(userText)
            const systemPrompt = chat.buildSystemPrompt({
                memories: this.memories || [],
                recalled: recalled,
                tone: toneState,
                slang: slangHits,
            })
            const messages = chat.buildMessages(systemPrompt, history, userText)
            full = await chat.streamChat({
                model: model,
                messages: messages,
                conversationId: this.data.cid,
                signal: controller ? controller.signal : undefined,
                onDelta: (delta) => { this.appendDelta(key, delta) },
            })
            this.markDone(key)
            if (full) {
                await store.addMessage(this.data.cid, 'assistant', full)
                this.globalHistory = (this.globalHistory || []).concat([
                    { role: 'user', content: userText },
                    { role: 'assistant', content: full },
                ])
            } else {
                // 没生成出正式回复：不要留一个永远「正在想…」的空气泡，
                // 也不要编一句补上，明确告知用户重试即可。
                this.removeMessage(key)
                this.setData({ errorText: '这次没能生成回答，点「重新生成」再试一次。' })
            }
            await store.updateConversation(this.data.id, { updated_at: new Date().toISOString() })
            await this.harvest(userText, full)
        } catch (error) {
            this.setData({ errorText: describeError(error) })
        } finally {
            this.controller = null
            this.setData({ busy: false, generating: false, canStop: false })
        }
    },

    appendMessage(role, content, key) {
        const now = new Date()
        const item = {
            key: key,
            role: role,
            content: content,
            messageType: 'text',
            imageUrl: '',
            timeText: formatTime(now),
            dateLabel: dateLabel(now),
            pending: true,
        }
        const list = this.data.messages.concat([item])
        const patch = { messages: list }
        // 只在用户处于底部时跟随新消息；上滑看历史时不打扰。
        if (this.followBottom !== false) {
            const bp = this.bottomPatch()
            patch.scrollTarget = bp.scrollTarget
            patch.scrollTopValue = bp.scrollTopValue
        }
        this.setData(patch, () => {
            // 新消息的行高要等渲染后才确定，回调里再校正一次，保证整条完整可见。
            if (this.followBottom !== false) this.scrollToLatest(true)
        })
    },

    // 流式 delta 不逐字 setData：先攒进缓冲区，按帧批量刷新。
    // 大模型每秒吐几十个字，逐字跨线程传数据＋改滚动位置就是卡顿根源。
    appendDelta(key, delta) {
        if (!this.deltaBuffer) this.deltaBuffer = {}
        const buffered = this.deltaBuffer[key]
        if (buffered) {
            buffered.text += delta
        } else {
            this.deltaBuffer[key] = { key: key, text: delta }
        }
        if (this.deltaTimer) return
        this.deltaTimer = setTimeout(() => {
            this.deltaTimer = null
            this.flushDeltas()
        }, 50)
    },

    // 把这一帧攒下的所有 delta 合并成一次 setData；只跟滚一次，不做多段校正。
    flushDeltas() {
        if (this.deltaTimer) {
            clearTimeout(this.deltaTimer)
            this.deltaTimer = null
        }
        const buffer = this.deltaBuffer
        if (!buffer) return
        this.deltaBuffer = null
        const list = this.data.messages
        const patch = {}
        let changed = false
        for (const key in buffer) {
            if (!Object.prototype.hasOwnProperty.call(buffer, key)) continue
            let index = -1
            for (let i = 0; i < list.length; i++) {
                if (list[i].key === key) { index = i; break }
            }
            if (index < 0) continue
            patch['messages[' + index + '].content'] = list[index].content + buffer[key].text
            patch['messages[' + index + '].pending'] = false
            changed = true
        }
        if (!changed) return
        if (this.followBottom !== false) {
            const bp = this.bottomPatch()
            patch.scrollTarget = bp.scrollTarget
            patch.scrollTopValue = bp.scrollTopValue
        }
        this.setData(patch)
    },

    markDone(key) {
        // 先把这一帧还没吐出的 delta 落定，避免结尾几个字被吞。
        this.flushDeltas()
        const list = this.data.messages
        let index = -1
        for (let i = 0; i < list.length; i++) {
            if (list[i].key === key) {
                index = i
                break
            }
        }
        if (index < 0) return
        const patch = {}
        patch['messages[' + index + '].pending'] = false
        this.setData(patch, () => {
            // 一段回复全部生成完，行高最终定型，做最后一次到位校正。
            if (this.followBottom !== false) this.scrollToLatest(true)
        })
    },

    onInputFocus() {
        this.setData({ inputFocused: true })
    },

    onInputBlur() {
        this.setData({ inputFocused: false })
    },

    removeMessage(key) {
        const list = this.data.messages.filter(function (m) { return m.key !== key })
        this.setData({ messages: list })
    },

    async harvest(userText, assistantText) {
        if (!assistantText) return
        try {
            const model = await chat.resolveModel()
            const items = await chat.extractMemories({
                model: model,
                userText: userText,
                assistantText: assistantText,
                existing: this.memories || [],
            })
            if (!items || items.length === 0) return
            // 只按「实际写入成功」的条数反馈，不把抽取数量当成已记住的数量。
            let savedCount = 0
            for (let i = 0; i < items.length; i++) {
                const result = await store.addMemory(items[i].content, items[i].category, this.data.cid)
                if (!result.error && result.data && result.data[0]) {
                    this.memories = (this.memories || []).concat([result.data[0]])
                    savedCount += 1
                }
            }
            this.setData({ memoryCount: (this.memories || []).length })
            if (savedCount > 0) {
                wx.showToast({ title: '记下了 ' + savedCount + ' 条', icon: 'none' })
            }
        } catch (error) {
            // 记忆沉淀失败不打断对话
        }
    },

    onStop() {
        this.abortCurrent()
    },

    abortCurrent() {
        if (this.controller) {
            try {
                this.controller.abort()
            } catch (error) {
                // 已经结束的请求无需处理
            }
            this.controller = null
        }
    },

    onCopy(event) {
        const content = event.currentTarget.dataset.content || ''
        if (!content) return
        wx.setClipboardData({ data: content })
    },
})

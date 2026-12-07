const { cloud } = require('../../utils/cloud')
const store = require('../../utils/store')

function pad(n) {
    return n < 10 ? '0' + n : '' + n
}

function formatTime(value) {
    if (!value) return ''
    const date = new Date(value)
    if (isNaN(date.getTime())) return ''
    return (date.getMonth() + 1) + '/' + date.getDate() + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes())
}

function newConversationId() {
    const hex = '0123456789abcdef'
    let value = ''
    for (let i = 0; i < 36; i++) {
        if (i === 8 || i === 13 || i === 18 || i === 23) {
            value += '-'
        } else if (i === 14) {
            value += '4'
        } else {
            value += hex[Math.floor(Math.random() * 16)]
        }
    }
    return value
}

Page({
    data: {
        authState: 'checking',
        viewState: 'loading',
        errorText: '',
        conversations: [],
        memoryCount: 0,
        creating: false,
    },

    onShow() {
        this.restore()
    },

    async restore() {
        this.setData({ authState: 'checking' })
        const result = await getApp().ensureSession()
        const session = result && result.data
        const error = result && result.error
        if (error || !session) {
            getApp().resetSession()
            this.setData({ authState: 'signed-out', conversations: [], memoryCount: 0 })
            return
        }
        this.setData({ authState: 'signed-in' })
        await this.load()
    },

    async onSignedIn(event) {
        getApp().resetSession()
        const phone = event && event.detail ? event.detail.phone : ''
        // 同手机号若已填过资料（本机记住或云端已有），直接进首页，不再进资料页重复输入。
        const cached = store.getProfileCacheFor(phone)
        let hasProfile = !!cached
        if (!hasProfile) {
            try {
                const result = await store.getProfile()
                const rows = (result && result.data) || []
                hasProfile = rows.length > 0 &&
                    typeof rows[0].age === 'number' &&
                    typeof rows[0].gender === 'string'
            } catch (error) {
                hasProfile = false
            }
        }
        await this.restore()
        if (!hasProfile) {
            wx.navigateTo({ url: '/pages/profile/profile?phone=' + encodeURIComponent(phone) })
        }
    },

    async load() {
        this.setData({ viewState: 'loading', errorText: '' })
        const conv = await store.listConversations()
        const mem = await store.listMemories()
        if (conv.error || mem.error) {
            const err = conv.error || mem.error
            this.setData({ viewState: 'error', errorText: err.message || '加载失败，请重试' })
            return
        }
        const list = (conv.data || []).map(function (item) {
            return {
                id: item.id,
                cid: item.conversation_id,
                title: item.title || '新对话',
                timeText: formatTime(item.updated_at || item.created_at),
            }
        })
        this.setData({
            conversations: list,
            memoryCount: (mem.data || []).length,
            viewState: list.length > 0 ? 'ready' : 'empty',
        })
    },

    async onNewChat() {
        if (this.data.creating) return
        this.setData({ creating: true })
        const cid = newConversationId()
        const result = await store.createConversation(cid, '新对话')
        this.setData({ creating: false })
        if (result.error || !result.data || result.data.length === 0) {
            wx.showToast({ title: '创建失败，请重试', icon: 'none' })
            return
        }
        wx.navigateTo({
            url: '/pages/chat/chat?id=' + result.data[0].id + '&cid=' + cid + '&title=' + encodeURIComponent('新对话'),
        })
    },

    onOpenChat(event) {
        const dataset = event.currentTarget.dataset
        wx.navigateTo({
            url: '/pages/chat/chat?id=' + dataset.id + '&cid=' + dataset.cid + '&title=' + encodeURIComponent(dataset.title || '新对话'),
        })
    },

    onDelete(event) {
        const dataset = event.currentTarget.dataset
        wx.showModal({
            title: '删除这段对话？',
            content: '里面的聊天记录会一起删除，无法恢复。',
            confirmText: '删除',
            confirmColor: '#c25b4a',
            success: (res) => {
                if (!res.confirm) return
                this.doDelete(dataset.id, dataset.cid)
            },
        })
    },

    async doDelete(id, cid) {
        const result = await store.removeConversation(id, cid)
        if (result.error) {
            wx.showToast({ title: '删除失败，请重试', icon: 'none' })
            return
        }
        await this.load()
    },

    onOpenMemory() {
        wx.navigateTo({ url: '/pages/memory/memory' })
    },

    onOpenTopics() {
        wx.navigateTo({ url: '/pages/topics/topics' })
    },

    onOpenVoice() {
        wx.navigateTo({ url: '/pages/voice/voice' })
    },

    async onSignOut() {
        await cloud.auth.signOut()
        getApp().resetSession()
        this.restore()
    },

    onRetry() {
        this.load()
    },
})

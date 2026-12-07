const store = require('../../utils/store')
const { CATEGORY_LABEL } = require('../../utils/chat')

const KEYS = ['fact', 'preference', 'experience', 'relationship', 'goal', 'other']
const NAMES = ['事实', '偏好', '经历', '关系', '目标', '其他']

function pad(n) {
    return n < 10 ? '0' + n : '' + n
}

function formatTime(value) {
    if (!value) return ''
    const date = new Date(value)
    if (isNaN(date.getTime())) return ''
    return (date.getMonth() + 1) + '/' + date.getDate() + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes())
}

Page({
    data: {
        authState: 'checking',
        viewState: 'loading',
        errorText: '',
        groups: [],
        total: 0,
        showEditor: false,
        editorTitle: '补一条',
        editorContent: '',
        editorId: null,
        categoryNames: NAMES,
        categoryIndex: 0,
        categoryLabel: NAMES[0],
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
            this.setData({ authState: 'signed-out' })
            return
        }
        this.setData({ authState: 'signed-in' })
        await this.load()
    },

    onSignedIn() {
        getApp().resetSession()
        this.restore()
    },

    async load() {
        this.setData({ viewState: 'loading', errorText: '' })
        const result = await store.listMemories()
        if (result.error) {
            this.setData({ viewState: 'error', errorText: result.error.message || '加载失败，请重试' })
            return
        }
        const rows = result.data || []
        const groups = []
        for (let i = 0; i < KEYS.length; i++) {
            const key = KEYS[i]
            const items = rows
                .filter(function (row) {
                    const category = CATEGORY_LABEL[row.category] ? row.category : 'other'
                    return category === key
                })
                .map(function (row) {
                    return {
                        id: row.id,
                        content: row.content,
                        category: row.category,
                        timeText: formatTime(row.created_at),
                    }
                })
            if (items.length > 0) {
                groups.push({ key: key, label: CATEGORY_LABEL[key], count: items.length, items: items })
            }
        }
        this.setData({
            groups: groups,
            total: rows.length,
            viewState: rows.length > 0 ? 'ready' : 'empty',
        })
    },

    onAdd() {
        this.setData({
            showEditor: true,
            editorTitle: '补一条',
            editorContent: '',
            editorId: null,
            categoryIndex: 0,
            categoryLabel: NAMES[0],
        })
    },

    onEdit(event) {
        const id = event.currentTarget.dataset.id
        let found = null
        for (let i = 0; i < this.data.groups.length; i++) {
            const items = this.data.groups[i].items
            for (let j = 0; j < items.length; j++) {
                if (String(items[j].id) === String(id)) {
                    found = items[j]
                    break
                }
            }
            if (found) break
        }
        if (!found) return
        const index = KEYS.indexOf(CATEGORY_LABEL[found.category] ? found.category : 'other')
        const safeIndex = index >= 0 ? index : 0
        this.setData({
            showEditor: true,
            editorTitle: '改一改',
            editorContent: found.content,
            editorId: found.id,
            categoryIndex: safeIndex,
            categoryLabel: NAMES[safeIndex],
        })
    },

    onCategoryChange(event) {
        const index = Number(event.detail.value)
        this.setData({ categoryIndex: index, categoryLabel: NAMES[index] || NAMES[0] })
    },

    onEditorInput(event) {
        this.setData({ editorContent: event.detail.value })
    },

    onCloseEditor() {
        this.setData({ showEditor: false })
    },

    noop() {},

    async onSave() {
        const content = (this.data.editorContent || '').trim()
        if (!content) {
            wx.showToast({ title: '写点内容再保存', icon: 'none' })
            return
        }
        const key = KEYS[this.data.categoryIndex] || 'fact'
        wx.showLoading({ title: '保存中' })
        const result = this.data.editorId
            ? await store.updateMemory(this.data.editorId, content)
            : await store.addMemory(content, key, null)
        wx.hideLoading()
        if (result.error) {
            wx.showToast({ title: '保存失败，请重试', icon: 'none' })
            return
        }
        this.setData({ showEditor: false })
        await this.load()
    },

    onDelete(event) {
        const id = event.currentTarget.dataset.id
        wx.showModal({
            title: '忘掉这一条？',
            content: '删除后她就不会再记得这件事了。',
            confirmText: '删除',
            confirmColor: '#c25b4a',
            success: (res) => {
                if (!res.confirm) return
                this.doDelete(id)
            },
        })
    },

    async doDelete(id) {
        const result = await store.removeMemory(id)
        if (result.error) {
            wx.showToast({ title: '删除失败，请重试', icon: 'none' })
            return
        }
        await this.load()
    },

    onRetry() {
        this.load()
    },

    onBack() {
        wx.navigateBack()
    },
})

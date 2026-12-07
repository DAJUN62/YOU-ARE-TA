// 话题推荐页：读用户资料 → 用可配置规则推荐 → 按分数排序展示。
// 时事类话题额外尝试新闻源；联网不可用/失败时回落离线快照并明确标注。
const store = require('../../utils/store')
const config = require('../../utils/registration-config')
const recommend = require('../../utils/recommend')
const news = require('../../utils/news')

const GENDER_LABEL = {}
config.GENDERS.forEach(function (g) { GENDER_LABEL[g.value] = g.label })

Page({
    data: {
        loading: true,
        profileText: '',
        topics: [],
        emptyText: '',
        errorText: '',
        newsNotice: '',
    },

    onShow() {
        this.load()
    },

    async load() {
        this.setData({ loading: true, errorText: '', emptyText: '', newsNotice: '' })
        const result = await store.getProfile()
        if (result && result.error) {
            this.setData({
                loading: false,
                errorText: (result.error && result.error.message) || '读取资料失败，请重试',
            })
            return
        }
        const rows = (result && result.data) || []
        const profile = rows.length > 0 ? rows[0] : null
        if (!profile || typeof profile.age !== 'number' || typeof profile.gender !== 'string') {
            this.setData({
                loading: false,
                errorText: '还没有填写年龄和性别，请先完善资料再看推荐。',
            })
            return
        }

        const genderText = GENDER_LABEL[profile.gender] || profile.gender
        this.setData({ profileText: profile.age + ' 岁 · ' + genderText })

        // 推荐引擎：纯函数，异常数据内部已兜底。
        const ranked = recommend.recommend(config.TOPICS, profile, config.MATCH_RULES)
        if (ranked.length === 0) {
            this.setData({
                loading: false,
                emptyText: recommend.describeEmpty(config.TOPICS, config.MATCH_RULES),
            })
            return
        }

        // 给新闻类话题补内容；失败标注 stale，不假装实时。
        const enriched = []
        for (let i = 0; i < ranked.length; i++) {
            const item = ranked[i]
            if (item.kind === 'news') {
                const feed = await news.fetchNews(item.topicId)
                item.newsItems = feed.items || []
                item.stale = feed.stale
                item.updatedAt = feed.updatedAt || ''
                if (feed.notice && !this.data.newsNotice) {
                    this.setData({ newsNotice: feed.notice })
                }
            }
            enriched.push(item)
        }
        this.setData({ topics: enriched, loading: false })
    },

    onRetry() {
        this.load()
    },

    onOpenTopic(event) {
        const id = event.currentTarget.dataset.id
        wx.showToast({ title: '已选话题：' + id, icon: 'none' })
    },

    onGoChat() {
        wx.navigateBack()
    },
})

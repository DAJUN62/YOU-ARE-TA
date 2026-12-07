// 时事新闻数据源：可配置联网获取，失败或未配置时回落到内置离线快照。
//
// 诚实说明（与 UI 展示一致）：
//   当前小程序是「个人主体 + 第三方代管域名」，无法配置 request 合法域名，
//   真机上不允许请求外部新闻接口，因此 NEWS_CONFIG.enabled 默认 false、endpoint 留空。
//   这不是代码缺陷，是小程序平台限制。要真正联网，需同时具备：
//     1) 已备案 HTTPS 域名 + 后端新闻代理（把密钥藏在后端，小程序不持有）
//     2) 小程序后台把该域名加入 request 合法域名
//     3) 非第三方代管、可自行配置域名的小程序
//   具备后把 enabled=true、endpoint=后端地址即可；未具备前，下面返回的数据都带 stale=true，
//   UI 会明确标注「离线内容，非实时」，绝不假装是刚抓的新闻。

const { NEWS_CONFIG } = require('./registration-config')

// 从内置快照取某话题的内容。
function snapshotFor(topicId) {
    const list = Array.isArray(NEWS_CONFIG.builtinSnapshot) ? NEWS_CONFIG.builtinSnapshot : []
    for (let i = 0; i < list.length; i++) {
        const item = list[i]
        if (item && item.topicId === topicId) return clone(item)
    }
    return null
}

function clone(obj) {
    return JSON.parse(JSON.stringify(obj))
}

// 联网获取（仅在 enabled 且 endpoint 非空时尝试）。失败一律回落，不抛出。
function fetchNews(topicId) {
    return new Promise(function (resolve) {
        const cfg = NEWS_CONFIG || {}
        const canFetch = cfg.enabled === true && typeof cfg.endpoint === 'string' && cfg.endpoint.length > 0
        if (!canFetch) {
            resolve(fallback(topicId, '未配置联网新闻源'))
            return
        }

        let settled = false
        function done(value) {
            if (settled) return
            settled = true
            resolve(value)
        }

        try {
            wx.request({
                url: String(cfg.endpoint).replace(/\/$/, '') + '?topicId=' + encodeURIComponent(topicId),
                method: 'GET',
                timeout: cfg.timeoutMs || 10000,
                success: function (res) {
                    const body = res && res.data
                    if (res && res.statusCode === 200 && body && Array.isArray(body.items)) {
                        done({
                            ok: true,
                            stale: false,
                            items: body.items,
                            updatedAt: body.updatedAt || '',
                            notice: '',
                        })
                        return
                    }
                    done(fallback(topicId, '新闻服务返回异常'))
                },
                fail: function () {
                    done(fallback(topicId, '网络连接失败'))
                },
            })
        } catch (e) {
            done(fallback(topicId, '新闻请求异常'))
        }
    })
}

function fallback(topicId, reason) {
    const snap = snapshotFor(topicId)
    return {
        ok: false,
        stale: true,
        items: snap ? [snap] : [],
        updatedAt: snap && snap.publishedAt ? snap.publishedAt : '',
        notice: '离线内容，非实时。' + (reason ? '（' + reason + '）' : ''),
    }
}

module.exports = { fetchNews, snapshotFor }

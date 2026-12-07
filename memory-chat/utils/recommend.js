// 话题推荐引擎：纯函数，不依赖 wx 或网络。数据异常时跳过坏数据、不抛错。
// 输入：用户资料 profile、话题数组 topics、规则数组 rules。
// 输出：推荐结果数组，按分数降序；每条带 reasons 说明命中了哪些规则。

// —— 数据清洗：把外部传入的异常数据挡在引擎外 ——————————————————
function isTopic(t) {
    return !!(t && typeof t === 'object' && typeof t.id === 'string' && t.id.length > 0)
}

function numOrNull(v) {
    return typeof v === 'number' && isFinite(v) ? v : null
}

// 话题资格过滤：年龄区间与性别。字段缺失或异常一律按「不限」处理，不误伤。
function eligible(topic, profile) {
    const min = numOrNull(topic.minAge)
    const max = numOrNull(topic.maxAge)
    const age = numOrNull(profile && profile.age)
    if (age !== null && min !== null && age < min) return false
    if (age !== null && max !== null && age > max) return false

    const genders = topic.genders
    const gender = profile && profile.gender
    if (genders === 'all' || !genders) return true
    if (!Array.isArray(genders)) return true // 异常数据：不据此排除
    if (typeof gender !== 'string') return true
    return genders.indexOf(gender) >= 0
}

// 规则处理器：命中返回 true。未知 handler 视为未命中（可配置扩展）。
const HANDLERS = {
    always: function () { return true },
    ageInRange: function (profile, params) {
        const age = numOrNull(profile && profile.age)
        if (age === null) return false
        const min = numOrNull(params && params.min)
        const max = numOrNull(params && params.max)
        if (min !== null && age < min) return false
        if (max !== null && age > max) return false
        return true
    },
    genderIn: function (profile, params) {
        const gender = profile && profile.gender
        const values = params && params.values
        if (typeof gender !== 'string' || !Array.isArray(values)) return false
        return values.indexOf(gender) >= 0
    },
    hasTag: function (profile, params, topic) {
        const tag = params && params.tag
        const tags = topic && topic.tags
        if (typeof tag !== 'string' || !Array.isArray(tags)) return false
        return tags.indexOf(tag) >= 0
    },
}

function ruleScore(rule, profile, topic) {
    if (!rule || typeof rule !== 'object' || typeof rule.handler !== 'string') return 0
    const handler = HANDLERS[rule.handler]
    if (typeof handler !== 'function') return 0
    let hit = false
    try {
        hit = !!handler(profile, rule.params || {}, topic)
    } catch (e) {
        hit = false
    }
    if (!hit) return 0
    const score = numOrNull(rule.score)
    return score === null ? 0 : score
}

// 主函数：筛选 + 打分 + 排序。
// rules 为空/异常：跳过打分，仅按 baseScore 排序，reasons 为空——不报错、不返回空列表（只要有合格话题）。
function recommend(topics, profile, rules) {
    const safeProfile = profile && typeof profile === 'object' ? profile : {}
    const safeTopics = Array.isArray(topics) ? topics.filter(isTopic) : []
    const safeRules = Array.isArray(rules) ? rules : []

    const results = []
    for (let i = 0; i < safeTopics.length; i++) {
        const topic = safeTopics[i]
        if (!eligible(topic, safeProfile)) continue

        let score = numOrNull(topic.baseScore) || 0
        const reasons = []
        for (let j = 0; j < safeRules.length; j++) {
            const rule = safeRules[j]
            const gained = ruleScore(rule, safeProfile, topic)
            if (gained !== 0) {
                score += gained
                if (typeof rule.id === 'string') reasons.push(rule.id)
                else reasons.push(rule.handler)
            }
        }

        results.push({
            topicId: topic.id,
            title: typeof topic.title === 'string' ? topic.title : topic.id,
            summary: typeof topic.summary === 'string' ? topic.summary : '',
            category: typeof topic.category === 'string' ? topic.category : '其他',
            kind: topic.kind === 'news' ? 'news' : 'static',
            score: score,
            baseScore: numOrNull(topic.baseScore) || 0, // 仅用于次级排序，不对外承诺
            reasons: reasons,
            sourceUrl: typeof topic.sourceUrl === 'string' ? topic.sourceUrl : '',
        })
    }

    // 明确排序规则：分数降序 → 基础分降序 → 标题字典序（稳定可预期）。
    results.sort(function (a, b) {
        if (b.score !== a.score) return b.score - a.score
        const ab = numOrNull(a.baseScore) || 0
        const bb = numOrNull(b.baseScore) || 0
        if (bb !== ab) return bb - ab
        return String(a.title).localeCompare(String(b.title))
    })

    for (let k = 0; k < results.length; k++) {
        results[k].rank = k + 1
    }
    return results
}

// 给页面用：无匹配原因的可读说明（数据异常/规则空/正常无匹配分开）。
function describeEmpty(topics, rules) {
    if (!Array.isArray(topics) || topics.length === 0) {
        return '话题列表为空，暂时没有可推荐的内容。'
    }
    if (!Array.isArray(rules) || rules.length === 0) {
        return '当前没有匹配的推荐规则。'
    }
    return '暂时没有适合你的话题，换个时间再来看看。'
}

module.exports = { recommend, describeEmpty, eligible, HANDLERS }

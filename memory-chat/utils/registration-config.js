// 注册与话题推荐的「唯一配置源」。所有阈值、选项、话题、规则都在这里，改这里即可，不用动逻辑代码。
//
// 数据结构约定（也用于后端建表参考）：
//   用户资料 Profile = { age:int, gender:string, createdAt:string, updatedAt:string }
//   话题     Topic   = { id, title, summary, category, kind:'static'|'news',
//                        minAge:int|null, maxAge:int|null, genders:string[]|'all',
//                        baseScore:number, tags:string[], sourceUrl?:string }
//   匹配规则 Rule    = { id, handler:'always'|'ageInRange'|'genderIn'|'hasTag',
//                        params:object, score:number }
//   推荐结果 Rec     = { topicId, title, summary, category, kind, score, rank,
//                        reasons:string[], sourceUrl?, publishedAt?, stale?:boolean }

// 年龄：合理整数范围。下限/上限都在此配置，校验与话题匹配共用。
const AGE = {
    min: 3,
    max: 120,
}

// 性别选项：可配置。value 是存库值，label 是展示文案。
// 增加/删除选项只需改这里，校验器与 UI 会同步生效。
const GENDERS = [
    { value: 'female', label: '女' },
    { value: 'male', label: '男' },
    { value: 'other', label: '其他' },
    { value: 'undisclosed', label: '不便透露' },
]

// 兴趣爱好选项：可多选，存库值为 value 数组。用户可在资料页补充自定义项。
const HOBBIES = [
    { value: 'reading', label: '阅读' },
    { value: 'music', label: '音乐' },
    { value: 'movie', label: '电影' },
    { value: 'sports', label: '运动' },
    { value: 'travel', label: '旅行' },
    { value: 'cooking', label: '做饭' },
    { value: 'photography', label: '摄影' },
    { value: 'game', label: '游戏' },
    { value: 'pet', label: '养宠物' },
    { value: 'plant', label: '养花种菜' },
    { value: 'handmade', label: '手工' },
    { value: 'finance', label: '理财' },
]
const HOBBY_MAX = 6 // 最多选 6 项，避免资料页变成勾选负担

// 话题列表。minAge/maxAge 为 null 表示不限；genders 为 'all' 表示不限。
// kind='news' 的是实时时事类话题，内容走 news.js；联网不可用时回落到 builtinSnapshot。
const TOPICS = [
    {
        id: 'career-growth',
        title: '聊聊工作与成长',
        summary: '眼下的目标、卡住的地方，或者一次拿得出手的进展。',
        category: '成长',
        kind: 'static',
        minAge: 18, maxAge: null, genders: 'all',
        baseScore: 10, tags: ['工作', '目标', '成长'],
    },
    {
        id: 'study-life',
        title: '学习与考试',
        summary: '在学什么、想搞懂什么，哪怕是一个小疑问。',
        category: '成长',
        kind: 'static',
        minAge: 3, maxAge: 24, genders: 'all',
        baseScore: 8, tags: ['学习', '考试', '校园'],
    },
    {
        id: 'relationships',
        title: '人和人之间',
        summary: '一段让你在意的关系，想说清楚却没说出口的话。',
        category: '关系',
        kind: 'static',
        minAge: 14, maxAge: null, genders: 'all',
        baseScore: 9, tags: ['关系', '家人', '朋友'],
    },
    {
        id: 'health-mind',
        title: '照顾好自己',
        summary: '睡眠、情绪、身体的小信号，都值得认真聊聊。',
        category: '生活',
        kind: 'static',
        minAge: 16, maxAge: null, genders: 'all',
        baseScore: 7, tags: ['健康', '情绪', '睡眠'],
    },
    {
        id: 'parenting',
        title: '养孩子这件事',
        summary: '孩子的成长、家里的日常，和那些没人替你决定的瞬间。',
        category: '生活',
        kind: 'static',
        minAge: 26, maxAge: null, genders: 'all',
        baseScore: 8, tags: ['家庭', '孩子', '育儿'],
    },
    {
        id: 'money-plan',
        title: '钱与打算',
        summary: '想攒下的、想买下的，或对未来的一个小规划。',
        category: '生活',
        kind: 'static',
        minAge: 20, maxAge: null, genders: 'all',
        baseScore: 6, tags: ['理财', '规划', '未来'],
    },
    {
        id: 'news-headline',
        title: '今天发生的事',
        summary: '刚更新的时事要闻，一起看看世界在聊什么。',
        category: '时事',
        kind: 'news',
        minAge: 12, maxAge: null, genders: 'all',
        baseScore: 6, tags: ['新闻', '时事'],
        sourceUrl: '', // 后端新闻代理地址，留空则只用离线快照
    },
    {
        id: 'news-industry',
        title: '行业里的新动向',
        summary: '与你所在领域相关的新鲜事。',
        category: '时事',
        kind: 'news',
        minAge: 18, maxAge: null, genders: 'all',
        baseScore: 5, tags: ['新闻', '行业'],
        sourceUrl: '',
    },
]

// 匹配规则（可配置）：命中即加分，用于排序。handler 对应 recommend.js 里的处理函数。
// 规则为空时：仍按话题自身的 minAge/maxAge/genders 做资格过滤，仅按 baseScore 排序。
const MATCH_RULES = [
    { id: 'rule-career-age', handler: 'ageInRange', params: { min: 18, max: 45 }, score: 6 },
    { id: 'rule-study-age', handler: 'ageInRange', params: { min: 3, max: 24 }, score: 6 },
    { id: 'rule-news-all', handler: 'hasTag', params: { tag: '新闻' }, score: 2 },
    { id: 'rule-baseline', handler: 'always', params: {}, score: 1 },
]

// 时事新闻：联网配置。默认关闭、地址留空。
// 说明：个人主体小程序 + 第三方代管域名无法配置 request 合法域名，因此真机联网获取不可行。
// 该能力是「预留接口」：填入已备案 HTTPS 后端代理地址后，代码会尝试联网；
// 失败或未配置时回落到内置离线快照，并在 UI 明确标注内容非实时。
const NEWS_CONFIG = {
    enabled: false,
    endpoint: '',
    timeoutMs: 10000,
    builtinSnapshot: [
        { topicId: 'news-headline', title: '离线示例：保持关注，稍后更新', publishedAt: '2026-11-19', source: '内置快照' },
    ],
}

module.exports = { AGE, GENDERS, HOBBIES, HOBBY_MAX, TOPICS, MATCH_RULES, NEWS_CONFIG }

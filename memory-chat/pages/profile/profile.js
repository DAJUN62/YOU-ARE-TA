// 资料页：年龄 / 性别 / 兴趣爱好。登录后的第二界面。
// 按手机号在本机记住资料：同一手机号再次登录时先带出缓存，云端 profiles 为权威来源。
// 退出登录后本机缓存仍保留，因此换设备外的同号重登不用重复输入。
const store = require('../../utils/store')
const registration = require('../../utils/registration')
const { GENDERS, HOBBIES, HOBBY_MAX } = require('../../utils/registration-config')

const GENDER_LABEL = {}
GENDERS.forEach(function (g) { GENDER_LABEL[g.value] = g.label })

function parseHobbies(raw) {
    if (!raw) return []
    if (Array.isArray(raw)) return raw
    try {
        const parsed = JSON.parse(raw)
        return Array.isArray(parsed) ? parsed : []
    } catch (error) {
        return []
    }
}

Page({
    data: {
        phone: '',
        age: '',
        gender: '',
        selectedHobbies: [],
        genderOptions: GENDERS,
        hobbyOptions: HOBBIES,
        hobbyMax: HOBBY_MAX,
        ageError: '',
        genderError: '',
        errorText: '',
        hintText: '',
        saving: false,
        fromCache: false,
        genderText: '',
        hobbyText: '',
    },

    onLoad(options) {
        const phone = options && options.phone ? decodeURIComponent(options.phone) : ''
        this.setData({ phone: phone })
        wx.setNavigationBarTitle({ title: '完善资料' })
        this.restore(phone)
    },

    // 同号带出：本机缓存先填；云端有资料则以云端为准覆盖。
    async restore(phone) {
        const cached = store.getProfileCacheFor(phone)
        if (cached) {
            this.applyProfile(cached, true)
        }
        try {
            const result = await store.getProfile()
            if (result && result.error) return // 云端失败时不影响缓存预填
            const rows = (result && result.data) || []
            if (rows.length === 0) return
            const row = rows[0]
            if (typeof row.age !== 'number' || typeof row.gender !== 'string') return
            this.applyProfile({
                age: row.age,
                gender: row.gender,
                hobbies: parseHobbies(row.hobbies),
            }, false)
        } catch (error) {
            // 读取失败不阻断填写
        }
    },

    applyProfile(profile, fromCache) {
        const hobbies = (profile.hobbies || []).slice(0, HOBBY_MAX)
        this.setData({
            age: String(profile.age),
            gender: profile.gender,
            selectedHobbies: hobbies,
            fromCache: !!fromCache,
            hintText: fromCache ? '已带出上次填的资料，改完再保存' : '已从云端带出你的资料',
            genderText: GENDER_LABEL[profile.gender] || profile.gender,
            hobbyText: hobbies.length > 0 ? hobbies.length + ' 项' : '',
            errorText: '',
        })
    },

    onAgeInput(event) {
        this.setData({ age: event.detail.value, ageError: '' })
    },

    onGenderTap(event) {
        this.setData({ gender: event.currentTarget.dataset.value, genderError: '' })
    },

    onHobbyTap(event) {
        const value = event.currentTarget.dataset.value
        const selected = this.data.selectedHobbies.slice()
        const index = selected.indexOf(value)
        if (index >= 0) selected.splice(index, 1)
        else {
            if (selected.length >= HOBBY_MAX) {
                wx.showToast({ title: '最多选 ' + HOBBY_MAX + ' 项', icon: 'none' })
                return
            }
            selected.push(value)
        }
        this.setData({ selectedHobbies: selected, hobbyText: selected.length > 0 ? selected.length + ' 项' : '' })
    },

    onSkip() {
        // 跳过不写云端也不写缓存：下次登录仍会进资料页，避免把"未填"误记成"已填"。
        wx.navigateBack()
    },

    async onSave() {
        if (this.data.saving) return
        const checked = registration.validateProfile({ age: this.data.age, gender: this.data.gender })
        if (!checked.ok) {
            this.setData({
                ageError: checked.errors.age || '',
                genderError: checked.errors.gender || '',
            })
            return
        }
        this.setData({ saving: true, errorText: '' })
        const hobbies = this.data.selectedHobbies.slice(0, HOBBY_MAX)
        let saved = false
        try {
            const result = await store.saveProfile(checked.value.age, checked.value.gender, hobbies)
            saved = !(result && result.error)
            if (!saved) {
                this.setData({ errorText: (result.error && result.error.message) || '保存失败，请重试' })
            }
        } catch (error) {
            this.setData({ errorText: '保存失败，请检查网络后重试' })
        }
        if (!saved) {
            this.setData({ saving: false })
            return
        }
        // 云端成功后才写本机缓存，保证"记住"的资料是真实存上的。
        store.saveProfileCacheFor(this.data.phone, checked.value.age, checked.value.gender, hobbies)
        this.setData({ saving: false })
        wx.showToast({ title: '已记住', icon: 'none' })
        setTimeout(function () { wx.navigateBack() }, 400)
    },
})

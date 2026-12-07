// 手机号验证码登录组件。只收手机号与验证码；年龄/性别/兴趣在资料页单独填写。
// 依赖 utils/cloud.js 的 { cloud }。登录成功后把手机号随事件传出，供资料页按号带出已填资料。

const { cloud } = require('../../utils/cloud');

const PHONE_RE = /^1\d{10}$/;
const COUNTDOWN_SECONDS = 60;

Component({
    data: {
        phone: '',
        code: '',
        sending: false,
        submitting: false,
        countdown: 0,
        tip: '',
        error: '',
    },

    lifetimes: {
        attached() {
            this.alive = true;
        },
        detached() {
            this.alive = false;
            this.stopCountdown();
        },
    },

    methods: {
        onPhoneInput(event) {
            this.setData({ phone: event.detail.value, error: '' });
        },

        onCodeInput(event) {
            this.setData({ code: event.detail.value, error: '' });
        },

        onAgeInput(event) {
            this.setData({ age: event.detail.value, ageError: '' });
        },

        onGenderTap(event) {
            this.setData({ gender: event.currentTarget.dataset.value, genderError: '' });
        },

        async sendCode() {
            if (this.data.sending || this.data.countdown > 0) {
                return;
            }
            const phone = (this.data.phone || '').trim();
            if (!PHONE_RE.test(phone)) {
                this.setData({ error: '请输入正确的 11 位手机号' });
                return;
            }
            this.setData({ sending: true, error: '', tip: '' });
            let sent;
            try {
                sent = await cloud.auth.sendOtp({ phone: phone });
            } catch (error) {
                sent = { data: null, error: { message: '' } };
            }
            if (this.alive === false) {
                return;
            }
            this.setData({ sending: false });
            if (sent.error) {
                this.setData({ error: sent.error.message || '验证码发送失败，请检查短信服务是否开通' });
                return;
            }
            this.challenge = {
                phone: phone,
                verificationId: sent.data.verificationId,
                isExistingUser: sent.data.isExistingUser,
            };
            this.setData({
                tip: '验证码已发送，请查收短信',
                countdown: COUNTDOWN_SECONDS,
            });
            this.startCountdown();
        },

        async submit() {
            if (this.data.submitting) {
                return;
            }
            const phone = (this.data.phone || '').trim();
            const code = (this.data.code || '').trim();
            if (!PHONE_RE.test(phone)) {
                this.setData({ error: '请输入正确的 11 位手机号' });
                return;
            }
            if (code === '') {
                this.setData({ error: '请输入短信里的验证码' });
                return;
            }
            const pending = this.challenge;
            if (!pending || pending.phone !== phone) {
                this.setData({ error: '请先获取当前手机号的验证码' });
                return;
            }

            this.setData({ submitting: true, error: '', tip: '' });
            let completed;
            try {
                completed = await cloud.auth.verifyOtp({
                    phone: pending.phone,
                    verificationId: pending.verificationId,
                    isExistingUser: pending.isExistingUser,
                    token: code,
                });
            } catch (error) {
                completed = { data: null, error: { message: '' } };
            }
            if (this.alive === false) {
                return;
            }
            if (completed.error) {
                this.setData({ submitting: false, error: completed.error.message || '登录失败，请重试' });
                return;
            }

            this.challenge = null;
            this.setData({ submitting: false, code: '', tip: '', error: '' });
            // 只把手机号交给上层；是否要填资料由资料页按号判断。
            this.triggerEvent('signedin', { phone: phone });
        },

        startCountdown() {
            this.stopCountdown();
            this.countdownTimer = setInterval(() => {
                const next = this.data.countdown - 1;
                if (next <= 0) {
                    this.stopCountdown();
                    this.setData({ countdown: 0 });
                    return;
                }
                this.setData({ countdown: next });
            }, 1000);
        },

        stopCountdown() {
            if (this.countdownTimer) {
                clearInterval(this.countdownTimer);
                this.countdownTimer = null;
            }
        },
    },
});

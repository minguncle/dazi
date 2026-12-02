import { createApp } from 'vue'
import { createRouter, createWebHashHistory } from 'vue-router'
import ElementPlus from 'element-plus'
import 'element-plus/dist/index.css'
// Global styles: the theme first, then the base reset and page-wide rules.
import './admin/styles/theme.css'
import './admin/styles/base.css'
import AdminApp from './admin/AdminApp.vue'
import RouterRoot from './admin/RouterRoot.vue'
import { installCapabilityControls } from './admin/auth/controls'
import { elementPlusConfig, i18n } from './admin/i18n'

// The management pages share a hash route and select a view with ovPage.
const router = createRouter({ history: createWebHashHistory('/admin/'), routes: [{ path: '/:pathMatch(.*)*', component: AdminApp }] })
const app = createApp(RouterRoot)
app.use(i18n)
// The language follows the page's (src/admin/i18n): RouterRoot's ElConfigProvider for the page itself, this for the
// boxes Element Plus draws outside it (message boxes and toasts).
app.use(ElementPlus, elementPlusConfig)
installCapabilityControls(app)
app.use(router).mount('#app')

<template>
  <v-app>
    <!-- Animated aurora backdrop, behind everything, works in both themes -->
    <div class="app-bg" aria-hidden="true">
      <span class="orb orb-1"></span>
      <span class="orb orb-2"></span>
      <span class="orb orb-3"></span>
    </div>

    <!-- AppSumo activation: takes priority over both login and the main app —
         a pending claim (even for an already-logged-in buyer picking "use an
         existing project") must not be lost behind either screen. -->
    <template v-if="appsumo.active">
      <AppSumoScreen @done="onAppSumoDone" />
    </template>

    <!-- Login screen (not authenticated) -->
    <template v-else-if="!auth.isLoggedIn">
      <LoginScreen />
    </template>

    <!-- Main app (authenticated) -->
    <template v-else>
      <v-app-bar elevation="0" density="compact">
        <v-app-bar-title>
          <span class="font-weight-bold">Impri</span>
          <span class="text-medium-emphasis text-body-2 ml-2">Approval Inbox</span>
        </v-app-bar-title>

        <template #append>
          <v-btn
            icon="mdi-help-circle-outline"
            title="How Impri works"
            aria-label="How Impri works"
            variant="text"
            size="small"
            @click="openHelp"
          />
          <v-btn
            icon="mdi-shield-key-outline"
            title="Recovery code"
            aria-label="Recovery code"
            variant="text"
            size="small"
            @click="recoveryCodeDialogOpen = true"
          />
          <v-btn
            icon="mdi-message-text-outline"
            title="Send feedback"
            aria-label="Send feedback"
            variant="text"
            size="small"
            @click="feedbackOpen = true"
          />
          <v-btn
            icon="mdi-cellphone-link"
            title="Connect a device"
            aria-label="Connect a device"
            variant="text"
            size="small"
            @click="connectDeviceOpen = true"
          />
          <v-btn
            :icon="isDark ? 'mdi-weather-sunny' : 'mdi-weather-night'"
            :title="isDark ? 'Switch to light mode' : 'Switch to dark mode'"
            :aria-label="isDark ? 'Switch to light mode' : 'Switch to dark mode'"
            variant="text"
            size="small"
            @click="toggleTheme"
          />
          <v-btn
            variant="text"
            size="small"
            prepend-icon="mdi-logout"
            @click="auth.logout()"
          >
            Sign out
          </v-btn>
        </template>

        <!-- Primary nav lives in the app-bar extension so it renders below the
             title row, not behind the fixed bar. -->
        <template #extension>
          <v-tabs v-model="activeTab" density="compact" color="primary" align-tabs="start">
            <v-tab value="inbox">
              Inbox
              <v-badge
                v-if="pendingTotal > 0"
                :content="pendingTotal"
                color="error"
                inline
                class="ml-1"
              />
            </v-tab>
            <v-tab value="watchers">Watchers</v-tab>
            <v-tab value="notifications">Notifications</v-tab>
            <v-tab value="billing">Billing</v-tab>
            <v-tab value="usage">Usage</v-tab>
            <v-tab value="audit">Audit</v-tab>
          </v-tabs>
        </template>
      </v-app-bar>

      <v-main>
        <v-container max-width="800" class="py-6">
          <!-- Recovery code setup banner — shown when no recovery code is set.
               Dismissible within the session; banner reappears on next login until code is set. -->
          <v-alert
            v-if="showRecoveryBanner"
            type="warning"
            variant="tonal"
            density="compact"
            closable
            class="mb-4"
            @click:close="recoveryBannerDismissed = true"
          >
            <span>
              Set up a recovery code so you don't lose access to this project if you lose your API key.
            </span>
            <v-btn
              size="small"
              variant="text"
              color="warning"
              class="ml-2"
              @click="recoveryCodeDialogOpen = true"
            >
              Set up
            </v-btn>
          </v-alert>

          <v-window v-model="activeTab">
            <!-- Inbox tab: eager so polling runs regardless of active tab -->
            <v-window-item value="inbox" eager>
              <GettingStarted
                v-if="showOnboarding"
                @go-watchers="activeTab = 'watchers'"
                @created="inbox.fetchActions()"
                @dismiss="showOnboarding = false"
              />
              <InboxList />
            </v-window-item>

            <v-window-item value="watchers">
              <WatchersScreen />
            </v-window-item>

            <v-window-item value="notifications">
              <NotificationsScreen />
            </v-window-item>

            <v-window-item value="billing">
              <BillingScreen />
            </v-window-item>

            <v-window-item value="usage">
              <UsageScreen />
            </v-window-item>

            <v-window-item value="audit">
              <AuditScreen />
            </v-window-item>
          </v-window>
        </v-container>
      </v-main>
    </template>

    <ConnectDeviceDialog :open="connectDeviceOpen" @close="connectDeviceOpen = false" />
    <FeedbackDialog :open="feedbackOpen" @close="feedbackOpen = false" />

    <RecoveryCodeDialog
      v-model="recoveryCodeDialogOpen"
      @generated="onRecoveryCodeGenerated"
    />

    <!-- A warning asks the reader to act, so it stays up longer. -->
    <v-snackbar
      v-model="snackbar"
      :timeout="snackbarColor === 'warning' ? 12000 : 5000"
      :color="snackbarColor"
      location="top"
    >
      {{ snackbarText }}
    </v-snackbar>
  </v-app>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, watch } from 'vue'
import { useTheme } from 'vuetify'
import { useAuthStore } from './stores/auth'
import { useInboxStore } from './stores/inbox'
import { useUsageStore } from './stores/usage'
import { useAppSumoStore } from './stores/appsumo'
import LoginScreen from './components/LoginScreen.vue'
import AppSumoScreen from './components/AppSumoScreen.vue'
import InboxList from './components/InboxList.vue'
import WatchersScreen from './components/WatchersScreen.vue'
import NotificationsScreen from './components/NotificationsScreen.vue'
import BillingScreen from './components/BillingScreen.vue'
import UsageScreen from './components/UsageScreen.vue'
import GettingStarted from './components/GettingStarted.vue'
import AuditScreen from './components/AuditScreen.vue'
import ConnectDeviceDialog from './components/ConnectDeviceDialog.vue'
import FeedbackDialog from './components/FeedbackDialog.vue'
import RecoveryCodeDialog from './components/RecoveryCodeDialog.vue'
import type { AppSumoOutcome } from './utils/appsumo'

const auth = useAuthStore()
const inbox = useInboxStore()
const usageStore = useUsageStore()
const appsumo = useAppSumoStore()

const activeTab = ref<'inbox' | 'watchers' | 'notifications' | 'billing' | 'usage' | 'audit'>('inbox')
const pendingTotal = computed(() => inbox.pendingTotal)

// First-run onboarding (dismissible, re-openable via the app-bar help button).
const showOnboarding = ref(localStorage.getItem('impri-onboarding-dismissed') !== '1')
function openHelp(): void {
  activeTab.value = 'inbox'
  showOnboarding.value = true
}

const theme = useTheme()
const isDark = computed(() => theme.global.current.value.dark)
function toggleTheme() {
  const next = isDark.value ? 'light' : 'dark'
  theme.global.name.value = next
  localStorage.setItem('impri-theme', next)
}

// Return trip from Stripe Checkout / portal: land on the Billing tab and
// confirm the outcome, then clean the query so a refresh doesn't repeat it.
const snackbar = ref(false)
const snackbarText = ref('')
const snackbarColor = ref<'success' | 'info' | 'warning'>('success')
const connectDeviceOpen = ref(false)
const feedbackOpen = ref(false)
const recoveryCodeDialogOpen = ref(false)
const recoveryBannerDismissed = ref(false)

// Show the banner when logged in and usage confirms no recovery code is set.
const showRecoveryBanner = computed(
  () => auth.isLoggedIn
    && !recoveryBannerDismissed.value
    && usageStore.usage !== null
    && usageStore.usage.has_recovery_code === false,
)

// Fetch usage when we log in (needed to know whether to show the banner).
watch(() => auth.isLoggedIn, (loggedIn) => {
  if (loggedIn) {
    void usageStore.fetchUsage()
  }
}, { immediate: true })

function onRecoveryCodeGenerated(): void {
  // Refresh usage so has_recovery_code flips to true and the banner disappears.
  void usageStore.fetchUsage()
}

// AppSumo activation finished. Land on the Inbox, not Billing: the first real
// buyer (2026-12-19) landed on Billing, which offers no next step, and did
// nothing after activating. A new project gets the first-run card even if this
// browser dismissed it before; the snackbar confirms the plan, and its limits
// stay one tab away. When the browser is not signed in to the project that got
// the plan, stay put and say where the plan went.
function onAppSumoDone(outcome: AppSumoOutcome): void {
  if (outcome === 'signed-in-elsewhere-or-out') {
    snackbarColor.value = 'warning'
    snackbarText.value =
      'The lifetime plan is now on the project whose key you entered, but signing in with that key failed. Sign in with it to use the plan.'
    snackbar.value = true
    return
  }
  activeTab.value = 'inbox'
  if (outcome === 'new-project') showOnboarding.value = true
  snackbarColor.value = 'success'
  snackbarText.value = 'Your AppSumo lifetime plan is active. See its limits under Billing.'
  snackbar.value = true
}

onMounted(() => {
  // Handles ?code=... from an AppSumo "Activate" redirect — strips it from
  // the URL/history itself (see useAppSumoStore.redeemFromUrl), independent
  // of the checkout query-param handling below.
  void appsumo.redeemFromUrl()

  // Add to Slack comes back with ?slack=connected or ?slack=error. The Notifications tab shows
  // the result and clears the parameter, so open it instead of landing on the inbox.
  if (new URLSearchParams(window.location.search).has('slack')) activeTab.value = 'notifications'

  const checkout = new URLSearchParams(window.location.search).get('checkout')
  if (checkout === 'success') {
    activeTab.value = 'billing'
    snackbarColor.value = 'success'
    snackbarText.value = 'Subscription active — thanks! Your plan is now live.'
    snackbar.value = true
  } else if (checkout === 'canceled') {
    activeTab.value = 'billing'
    snackbarColor.value = 'info'
    snackbarText.value = 'Checkout canceled — no charge was made.'
    snackbar.value = true
  }
  if (checkout) {
    window.history.replaceState({}, '', window.location.pathname)
  }
})
</script>

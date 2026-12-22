<template>
  <v-container class="fill-height" fluid>
    <v-row justify="center" align="center">
      <v-col cols="12" sm="8" md="6" lg="5">
        <v-card elevation="2" rounded="lg">
          <v-card-title class="pa-6 pb-2">
            <div class="text-h5 font-weight-bold">Impri</div>
            <div class="text-body-2 text-medium-emphasis">AppSumo activation</div>
          </v-card-title>

          <!-- Redeeming the activation code -->
          <v-card-text v-if="store.redeeming" class="pa-6 text-center">
            <v-progress-circular indeterminate color="primary" class="mb-4" />
            <p class="text-body-2 text-medium-emphasis">Activating your license…</p>
          </v-card-text>

          <!-- New project created: reveal key + recovery code once -->
          <template v-else-if="revealKey">
            <v-card-text class="pa-6">
              <!-- A second activation code redeemed while this key is still shown. -->
              <v-alert v-if="store.redeemError" type="error" variant="tonal" density="compact" class="mb-4">
                {{ store.redeemError }}
              </v-alert>
              <v-alert type="warning" variant="tonal" density="compact" class="mb-4">
                Neither of these will be shown again. Save both now, somewhere like a password
                manager — the recovery code is your only way back in if you lose the key.
              </v-alert>

              <p class="text-body-2 text-medium-emphasis mb-2">
                Your admin key, for signing in. Don't give it to an agent; create a separate key for each one:
              </p>
              <div class="d-flex align-center gap-2 mb-4">
                <code class="key-box">{{ revealKey.key }}</code>
                <v-btn
                  :icon="copied === 'key' ? 'mdi-check' : 'mdi-content-copy'"
                  variant="text"
                  size="small"
                  title="Copy API key"
                  aria-label="Copy API key"
                  @click="copy('key')"
                />
              </div>

              <p class="text-body-2 text-medium-emphasis mb-2">
                Recovery code — regains access if you ever lose all your API keys:
              </p>
              <div class="d-flex align-center gap-2 mb-4">
                <code class="key-box">{{ revealKey.recovery_code }}</code>
                <v-btn
                  :icon="copied === 'recovery_code' ? 'mdi-check' : 'mdi-content-copy'"
                  variant="text"
                  size="small"
                  title="Copy recovery code"
                  aria-label="Copy recovery code"
                  @click="copy('recovery_code')"
                />
              </div>

              <v-alert v-if="finishError" type="error" variant="tonal" density="compact" class="mb-4">
                {{ finishError }}
              </v-alert>

              <v-checkbox
                v-model="savedConfirmed"
                density="compact"
                hide-details
                color="primary"
                label="I've saved both the API key and the recovery code"
              />
            </v-card-text>
            <v-card-actions class="pa-4 pt-0">
              <v-spacer />
              <v-btn
                color="primary"
                variant="flat"
                :disabled="!savedConfirmed"
                :loading="finishing"
                @click="finishNewProject"
              >
                Continue to Impri
              </v-btn>
            </v-card-actions>
          </template>

          <!-- Redeem failed -->
          <v-card-text v-else-if="store.redeemError" class="pa-6">
            <v-alert type="error" variant="tonal" density="compact">{{ store.redeemError }}</v-alert>
          </v-card-text>

          <!-- Nothing redeemed and no code in the URL: help text -->
          <v-card-text v-else-if="!store.license" class="pa-6">
            <p class="text-body-2 text-medium-emphasis">
              Open your AppSumo account → Products → Impri → Activate to start.
            </p>
          </v-card-text>


          <!-- License redeemed: choose where it goes -->
          <v-card-text v-else class="pa-6">
            <div class="text-h6 font-weight-bold mb-3">{{ tierLabel }}</div>
            <v-list density="compact" class="pa-0 mb-4">
              <v-list-item class="px-0" min-height="24">
                <template #prepend>
                  <v-icon size="14" color="success" class="mr-2">mdi-check</v-icon>
                </template>
                <v-list-item-title class="text-body-2">
                  {{ store.license!.limits.approvals_per_month }} approvals / month
                </v-list-item-title>
              </v-list-item>
              <v-list-item class="px-0" min-height="24">
                <template #prepend>
                  <v-icon size="14" color="success" class="mr-2">mdi-check</v-icon>
                </template>
                <v-list-item-title class="text-body-2">
                  {{ store.license!.limits.watchers }} active watchers
                </v-list-item-title>
              </v-list-item>
              <v-list-item class="px-0" min-height="24">
                <template #prepend>
                  <v-icon size="14" color="success" class="mr-2">mdi-check</v-icon>
                </template>
                <v-list-item-title class="text-body-2">
                  Checks as often as every {{ minWatcherIntervalMinutes }} min
                </v-list-item-title>
              </v-list-item>
            </v-list>

            <v-alert v-if="store.bound" type="warning" variant="tonal" density="compact" class="mb-4">
              This license is already active on another Impri project. Claiming it now will move
              it here, and that other project will return to the Free plan.
            </v-alert>

            <v-alert
              v-if="store.claimError"
              type="error"
              variant="tonal"
              density="compact"
              class="mb-4"
              closable
              @click:close="store.claimError = null"
            >
              {{ store.claimError }}
              <div v-if="store.claimRetryable" class="mt-2">
                <v-btn size="small" variant="text" color="error" :loading="store.claiming" @click="retry">
                  Retry
                </v-btn>
              </div>
            </v-alert>

            <v-divider class="mb-4" />

            <div class="mb-4">
              <div class="text-subtitle-2 font-weight-medium mb-2">Create a new project</div>
              <v-text-field
                v-model="newProjectName"
                label="Project name (optional)"
                variant="outlined"
                density="comfortable"
                class="mb-2"
                :disabled="store.claiming"
              />
              <v-btn
                color="primary"
                block
                :disabled="store.claiming"
                :loading="store.claiming && claimMode === 'new'"
                @click="claimNew"
              >
                Create project
              </v-btn>
            </div>

            <v-divider class="mb-4" />

            <div>
              <div class="text-subtitle-2 font-weight-medium mb-2">Use an existing project</div>

              <template v-if="auth.isLoggedIn">
                <p class="text-body-2 text-medium-emphasis mb-2">
                  This applies the lifetime plan to your currently signed-in project.
                </p>
                <v-btn
                  color="primary"
                  variant="outlined"
                  block
                  class="mb-3"
                  :disabled="store.claiming"
                  :loading="store.claiming && claimMode === 'currentKey'"
                  @click="claimWithCurrentKey"
                >
                  Use this project
                </v-btn>
                <p class="text-body-2 text-medium-emphasis mb-2">Or another project's admin key:</p>
              </template>
              <v-text-field
                v-model="adminKeyInput"
                label="Admin API key"
                placeholder="im_..."
                type="password"
                variant="outlined"
                density="comfortable"
                autocomplete="off"
                class="mb-2"
                :disabled="store.claiming"
              />
              <v-btn
                color="primary"
                variant="outlined"
                block
                :disabled="store.claiming || !adminKeyInput.trim()"
                :loading="store.claiming && claimMode === 'pastedKey'"
                @click="claimWithPastedKey"
              >
                Claim with this key
              </v-btn>
            </div>
          </v-card-text>

          <v-card-actions v-if="!store.redeeming && !revealKey" class="pa-4 pt-0">
            <v-btn variant="text" :disabled="store.claiming" @click="store.finish()">Back to Impri</v-btn>
          </v-card-actions>
        </v-card>
      </v-col>
    </v-row>
  </v-container>
</template>

<script setup lang="ts">
import { ref, computed } from 'vue'
import { useAppSumoStore } from '../stores/appsumo'
import { useAuthStore } from '../stores/auth'
import { appsumoLicenseLabel, type AppSumoOutcome } from '../utils/appsumo'

const emit = defineEmits<{ done: [outcome: AppSumoOutcome] }>()

const store = useAppSumoStore()
const auth = useAuthStore()

const tierLabel = computed(() => (store.license ? appsumoLicenseLabel(store.license) : ''))
const minWatcherIntervalMinutes = computed(() =>
  store.license ? Math.max(1, Math.round(store.license.limits.min_watcher_interval_sec / 60)) : 0,
)

const newProjectName = ref('')
const adminKeyInput = ref('')
const claimMode = ref<'new' | 'currentKey' | 'pastedKey' | null>(null)

const revealKey = computed(() =>
  store.claimResult?.key && store.claimResult.recovery_code
    ? { key: store.claimResult.key, recovery_code: store.claimResult.recovery_code }
    : null,
)

async function claimNew(): Promise<void> {
  claimMode.value = 'new'
  const name = newProjectName.value.trim()
  await store.claim({ newProject: name ? { name } : {} })
  // On success, store.claimResult carries key/recovery_code — the reveal
  // card takes over; nothing else to do here until the buyer confirms it.
}

async function claimWithCurrentKey(): Promise<void> {
  if (!auth.apiKey) return
  claimMode.value = 'currentKey'
  const res = await store.claim({ adminKey: auth.apiKey })
  // Already logged in with this project's key — nothing left to do.
  if (res) finishExistingProject(true)
}

async function claimWithPastedKey(): Promise<void> {
  const key = adminKeyInput.value.trim()
  if (!key) return
  claimMode.value = 'pastedKey'
  const res = await store.claim({ adminKey: key })
  if (res) finishExistingProject(await auth.login(key))
}

async function retry(): Promise<void> {
  // A retry claims with the key of the failed attempt, whatever the key field
  // holds by now, so signing in must use that same key.
  const claimedKey = store.lastClaimAdminKey()
  const res = await store.retryClaim()
  if (!res) return
  if (revealKey.value) return // new-project reveal card takes over on its own
  // An existing-project retry (current key or pasted key) succeeded.
  const signedIn = claimMode.value === 'pastedKey' ? claimedKey !== null && (await auth.login(claimedKey)) : true
  finishExistingProject(signedIn)
}

// The license is now on an existing project. When signing in with a pasted key
// failed, the browser is still on another project or on the login screen, so
// the app must say where the plan went instead of confirming it in place.
function finishExistingProject(signedIn: boolean): void {
  store.finish()
  emit('done', signedIn ? 'existing-project' : 'signed-in-elsewhere-or-out')
}

// ─── New-project key/recovery-code reveal ──────────────────────────────────

const copied = ref<'key' | 'recovery_code' | null>(null)
const savedConfirmed = ref(false)
const finishing = ref(false)
const finishError = ref<string | null>(null)

function copy(field: 'key' | 'recovery_code'): void {
  if (!revealKey.value) return
  void navigator.clipboard?.writeText(revealKey.value[field])
  copied.value = field
  setTimeout(() => { if (copied.value === field) copied.value = null }, 1_500)
}

async function finishNewProject(): Promise<void> {
  if (!revealKey.value) return
  finishing.value = true
  finishError.value = null
  try {
    // This card is the only place the new key is shown. If signing in with it
    // fails (network, server error), keep the card so the buyer can try again
    // instead of losing the key.
    if (!(await auth.login(revealKey.value.key))) {
      finishError.value = auth.loginError
      return
    }
    savedConfirmed.value = false
    if (store.acknowledgeResult()) emit('done', 'new-project')
  } finally {
    finishing.value = false
  }
}
</script>

<style scoped>
.key-box {
  flex: 1;
  min-width: 0;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  word-break: break-all;
  background: rgba(0, 0, 0, 0.06);
  border: 1px solid rgba(0, 0, 0, 0.12);
  border-radius: 8px;
  padding: 8px 10px;
}

.v-theme--dark .key-box {
  background: rgba(0, 0, 0, 0.28);
  border: 1px solid rgba(255, 255, 255, 0.1);
}

.gap-2 {
  gap: 8px;
}
</style>

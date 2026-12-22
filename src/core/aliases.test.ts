import { assert, test } from 'orca/testing'
import { guessPackage, IMPORT_ALIASES, namespaceHint } from './aliases'

test('guessPackage maps well-known import names to their package', () => {
  assert.equal(guessPackage('cv2'), 'opencv-python')
  assert.equal(guessPackage('sklearn'), 'scikit-learn')
  assert.equal(guessPackage('sklearn.ensemble'), 'scikit-learn')
  assert.equal(guessPackage('PIL'), 'pillow')
  assert.equal(guessPackage('PIL.Image'), 'pillow')
  assert.equal(guessPackage('yaml'), 'PyYAML')
})

test('guessPackage takes the longest dotted prefix in the table', () => {
  assert.equal(guessPackage('google.cloud.bigquery'), 'google-cloud-bigquery')
  assert.equal(guessPackage('google.cloud.bigquery.client'), 'google-cloud-bigquery')
})

test('guessPackage falls back to the top-level name', () => {
  assert.equal(guessPackage('polars'), 'polars')
  assert.equal(guessPackage('dlt.sources.rest_api'), 'dlt')
})

test('guessPackage does not match a prefix that is not a whole dotted part', () => {
  assert.equal(guessPackage('cv2x'), 'cv2x')
  assert.equal(guessPackage('google.cloud.bigquery_storage'), 'google-cloud-bigquery-storage')
})

test('guessPackage names google-cloud-* packages from the module under google.cloud', () => {
  assert.equal(guessPackage('google.cloud.storage'), 'google-cloud-storage')
  assert.equal(guessPackage('google.cloud.secret_manager'), 'google-cloud-secret-manager')
  assert.equal(guessPackage('google.cloud.storage.blob'), 'google-cloud-storage')
})

test('guessPackage drops the API version of a versioned google.cloud module', () => {
  assert.equal(guessPackage('google.cloud.bigquery_storage_v1'), 'google-cloud-bigquery-storage')
  assert.equal(guessPackage('google.cloud.aiplatform_v1.types'), 'google-cloud-aiplatform')
  for (const v of ['v2', 'v1beta1', 'v1alpha', 'v1p1beta1']) {
    assert.equal(guessPackage(`google.cloud.speech_${v}`), 'google-cloud-speech', v)
  }
  // Only a version suffix: a name that merely ends in a `v` word stays whole.
  assert.equal(guessPackage('google.cloud.smart_tv'), 'google-cloud-smart-tv')
  assert.equal(guessPackage('google.cloud.my_vault'), 'google-cloud-my-vault')
  assert.equal(guessPackage('google.cloud.iap_v1x'), 'google-cloud-iap-v1x')
})

test('guessPackage names azure-* packages', () => {
  assert.equal(guessPackage('azure.identity'), 'azure-identity')
  assert.equal(guessPackage('azure.core.exceptions'), 'azure-core')
  assert.equal(guessPackage('azure.storage.blob'), 'azure-storage-blob')
  assert.equal(guessPackage('azure.keyvault.secrets'), 'azure-keyvault-secrets')
  assert.equal(guessPackage('azure.mgmt.compute'), 'azure-mgmt-compute')
  assert.equal(guessPackage('azure.mgmt.compute.models'), 'azure-mgmt-compute')
})

test('guessPackage gives no guess for a bare namespace package, never the unrelated top-level name', () => {
  for (const m of ['google', 'google.cloud', 'azure', 'azure.mgmt', 'google.genai', 'azure.storage', 'azure.keyvault']) {
    assert.equal(guessPackage(m), undefined, m)
  }
})

test('namespaceHint explains a missing guess and stays silent otherwise', () => {
  assert.equal(namespaceHint('google.cloud'), 'Namespace package: install the specific google-cloud-… package')
  assert.equal(namespaceHint('azure.mgmt'), 'Namespace package: install the specific azure-mgmt-… package')
  assert.equal(namespaceHint('azure'), 'Namespace package: install the specific azure-… package')
  assert.equal(namespaceHint('azure.storage'), 'Namespace package: install the specific azure-storage-… package')
  assert.equal(namespaceHint('google'), 'Namespace package: install the specific google-cloud-… package')
  assert.equal(namespaceHint('google.genai'), 'Namespace package: install the specific google-… package')
  assert.equal(namespaceHint('google.cloud.bigquery'), undefined)
  assert.equal(namespaceHint('dlt'), undefined)
})

test('the alias table is exactly the five known aliases', () => {
  assert.deepEqual(IMPORT_ALIASES, {
    cv2: 'opencv-python',
    sklearn: 'scikit-learn',
    PIL: 'pillow',
    yaml: 'PyYAML',
    'google.cloud.bigquery': 'google-cloud-bigquery'
  })
})

{{/*
Session-container settings shared by the configmap and the RBAC/admission templates, which have
to agree on them: the backend names namespaces with this prefix and the admission policy admits
only that prefix.
*/}}
{{- define "agenthub.sessionContainerPrefix" -}}
{{- .Values.sessionContainers.namespacePrefix | default (printf "%s-" .Values.sessionsNamespace) -}}
{{- end -}}
{{- define "agenthub.sessionContainerRole" -}}
{{- printf "%s-session-containers" .Release.Namespace -}}
{{- end -}}
{{/*
TCP egress ports of a session pod, as allow-agent-egress in networkpolicy.yaml renders them
(DNS aside). Helper containers get the same list; keep the two in step — the browser-values
test asserts they match.
*/}}
{{- define "agenthub.agentEgressTcpPorts" -}}
{{- $ports := list 443 22 80 -}}
{{- range .Values.agent.extraEgressPorts }}{{ $ports = append $ports . }}{{ end -}}
{{- if and .Values.objectStorage.enabled (not (has 3900 .Values.agent.extraEgressPorts)) }}{{ $ports = append $ports 3900 }}{{ end -}}
{{- join "," $ports -}}
{{- end -}}

{{- define "agenthub.labels" -}}
app.kubernetes.io/name: agenthub
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{- end }}

{{- /* An empty image.tag means the chart's appVersion, so chart X installs the images of
       release X. A moving default such as "latest" under IfNotPresent let an install of one
       chart run whatever main had published, never moved on upgrade, and let nodes that
       pulled at different times run different builds. A moving tag stays possible, but
       only when someone sets it. */ -}}
{{- define "agenthub.imageTag" -}}
{{- .Values.image.tag | default .Chart.AppVersion | toString -}}
{{- end -}}

{{- define "agenthub.backendImage" -}}
{{ .Values.image.registry }}/backend:{{ include "agenthub.imageTag" . }}
{{- end }}

{{- define "agenthub.frontendImage" -}}
{{ .Values.image.registry }}/frontend:{{ include "agenthub.imageTag" . }}
{{- end }}

{{- define "agenthub.agentImage" -}}
{{ include "agenthub.claudeAgentImage" . }}
{{- end }}

{{- define "agenthub.claudeAgentImage" -}}
{{- $override := .Values.agent.images.claude | default "" | trim -}}
{{- if $override -}}
{{- $override -}}
{{- else -}}
{{- $registry := required "image.registry is required when agent.images.claude is empty" .Values.image.registry | trimSuffix "/" -}}
{{- $tag := include "agenthub.imageTag" . -}}
{{- printf "%s/agent-runtime-claude:%s" $registry $tag -}}
{{- end -}}
{{- end }}

{{- define "agenthub.codexAgentImage" -}}
{{- $override := .Values.agent.images.codex | default "" | trim -}}
{{- if $override -}}
{{- $override -}}
{{- else -}}
{{- $registry := required "image.registry is required when agent.images.codex is empty" .Values.image.registry | trimSuffix "/" -}}
{{- $tag := include "agenthub.imageTag" . -}}
{{- printf "%s/agent-runtime-codex:%s" $registry $tag -}}
{{- end -}}
{{- end }}

{{- define "agenthub.cursorAgentImage" -}}
{{- $override := .Values.agent.images.cursor | default "" | trim -}}
{{- if $override -}}
{{- $override -}}
{{- else -}}
{{- $registry := required "image.registry is required when agent.images.cursor is empty" .Values.image.registry | trimSuffix "/" -}}
{{- $tag := include "agenthub.imageTag" . -}}
{{- printf "%s/agent-runtime-cursor:%s" $registry $tag -}}
{{- end -}}
{{- end }}

{{- define "agenthub.openclawAgentImage" -}}
{{- $override := .Values.agent.images.openclaw | default "" | trim -}}
{{- if $override -}}
{{- $override -}}
{{- else -}}
{{- $registry := required "image.registry is required when agent.images.openclaw is empty" .Values.image.registry | trimSuffix "/" -}}
{{- $tag := include "agenthub.imageTag" . -}}
{{- printf "%s/agent-runtime-openclaw:%s" $registry $tag -}}
{{- end -}}
{{- end }}

{{- define "agenthub.browserImage" -}}
{{- $repository := required "browser.image.repository is required" .Values.browser.image.repository | trimSuffix "/" -}}
{{- /* Follow the shared tag like every other component; browser.image.tag only overrides it. */ -}}
{{- $tag := .Values.browser.image.tag | default (include "agenthub.imageTag" .) -}}
{{- printf "%s:%s" $repository $tag -}}
{{- end }}

{{- /* The effective S3 settings. With objectStorage.enabled the in-cluster Garage service is
       the default for the three values that would otherwise have to be repeated by hand, but
       an explicit s3.* value still wins: that is how an existing deployment is pointed
       somewhere else without first tearing the store down. */ -}}
{{- define "agenthub.s3ServiceUrl" -}}
{{- if .Values.s3.serviceUrl -}}
{{ .Values.s3.serviceUrl }}
{{- else if .Values.objectStorage.enabled -}}
http://garage.{{ .Release.Namespace }}.svc.cluster.local:3900
{{- end -}}
{{- end }}

{{- define "agenthub.s3AccessKey" -}}
{{- if .Values.s3.accessKey -}}
{{ .Values.s3.accessKey }}
{{- else if .Values.objectStorage.enabled -}}
{{ required "objectStorage.accessKey is required when objectStorage.enabled=true" .Values.objectStorage.accessKey }}
{{- end -}}
{{- end }}

{{- define "agenthub.s3SecretKey" -}}
{{- if .Values.s3.secretKey -}}
{{ .Values.s3.secretKey }}
{{- else if .Values.objectStorage.enabled -}}
{{ required "objectStorage.secretKey is required when objectStorage.enabled=true" .Values.objectStorage.secretKey }}
{{- end -}}
{{- end }}

{{- define "agenthub.postgresConnectionString" -}}
{{- if .Values.postgres.enabled -}}
Host=postgres.{{ .Release.Namespace }}.svc.cluster.local;Database=agenthub;Username=agenthub;Password={{ required "postgres.password is required when postgres.enabled=true" .Values.postgres.password }}
{{- else -}}
{{ required "externalDatabase.connectionString is required when postgres.enabled=false" .Values.externalDatabase.connectionString }}
{{- end -}}
{{- end }}

{{- define "agenthub.opencodeAgentImage" -}}
{{- $override := .Values.agent.images.opencode | default "" | trim -}}
{{- if $override -}}
{{- $override -}}
{{- else -}}
{{- $registry := required "image.registry is required when agent.images.opencode is empty" .Values.image.registry | trimSuffix "/" -}}
{{- $tag := include "agenthub.imageTag" . -}}
{{- printf "%s/agent-runtime-opencode:%s" $registry $tag -}}
{{- end -}}
{{- end }}

{{- /* auth.* is read through dig: `helm upgrade --reuse-values` from a release older than these
       values carries no auth block at all, and a plain .Values.auth.apiKey would fail the
       upgrade with a nil pointer.
       Which login guards the API (docs/no-oidc-api-key.md): oidc, apiKey or insecureDev. */}}
{{- define "agenthub.authMode" -}}
{{- if .Values.oidc.authority -}}oidc
{{- else if eq (toString (dig "auth" "insecureDevMode" false .Values.AsMap)) "true" -}}insecureDev
{{- else -}}apiKey
{{- end -}}
{{- end -}}

{{- define "agenthub.apiKeyExistingSecret" -}}
{{- dig "auth" "apiKey" "existingSecret" "" .Values.AsMap -}}
{{- end -}}

{{- define "agenthub.apiKeySecretName" -}}
{{- include "agenthub.apiKeyExistingSecret" . | default "agenthub-api-key" -}}
{{- end -}}

{{- define "agenthub.apiKeySecretKey" -}}
{{- if include "agenthub.apiKeyExistingSecret" . -}}{{ dig "auth" "apiKey" "existingSecretKey" "" .Values.AsMap | default "api-key" }}{{- else -}}api-key{{- end -}}
{{- end -}}

{{- /* Under OIDC, the name the API key acted as before the switch. The backend no longer gets
       Auth__ApiKeyOwner then, but sessions, credentials and projects are still stored under that
       name, and the identity-provider user who signs in with it would inherit them and could be
       promoted by mistake (docs/admin-bootstrap.md). Carried forward through the ConfigMap, so the
       upgrade after the switch, when the API-key Secret is gone, still knows it. Empty when none
       is known, e.g. under `helm template`, where lookup returns nothing. */}}
{{- define "agenthub.formerApiKeyOwner" -}}
{{- $owner := dig "auth" "apiKey" "owner" "" .Values.AsMap -}}
{{- $secret := lookup "v1" "Secret" .Release.Namespace "agenthub-api-key" -}}
{{- $config := lookup "v1" "ConfigMap" .Release.Namespace "agenthub-config" -}}
{{- if $owner -}}
{{- $owner -}}
{{- else if and $config $config.data (hasKey $config.data "Auth__FormerApiKeyOwner") -}}
{{- index $config.data "Auth__FormerApiKeyOwner" -}}
{{- else if and $config $config.data (hasKey $config.data "Auth__ApiKeyOwner") -}}
{{- index $config.data "Auth__ApiKeyOwner" -}}
{{- else if and $secret $secret.data (hasKey $secret.data "owner") -}}
{{- index $secret.data "owner" | b64dec -}}
{{- end -}}
{{- end -}}

{{- /* The owner the API key acts as. Decided once and then read back from the cluster: a later
       upgrade must not move an install from "admin" to "dev" or back, which would hide every
       session it has. The ConfigMap is the fallback for a Secret someone deleted to rotate the
       key, and for auth.apiKey.existingSecret. With neither, an upgrade means the release existed
       before the key did — it ran in the open mode where everything belonged to "dev". */}}
{{- define "agenthub.apiKeyOwner" -}}
{{- $owner := dig "auth" "apiKey" "owner" "" .Values.AsMap -}}
{{- $existingSecret := include "agenthub.apiKeyExistingSecret" . -}}
{{- $secret := lookup "v1" "Secret" .Release.Namespace "agenthub-api-key" -}}
{{- $config := lookup "v1" "ConfigMap" .Release.Namespace "agenthub-config" -}}
{{- if $owner -}}
{{- $owner -}}
{{- else if and (not $existingSecret) $secret $secret.data (hasKey $secret.data "owner") -}}
{{- index $secret.data "owner" | b64dec -}}
{{- else if and $config $config.data (hasKey $config.data "Auth__ApiKeyOwner") -}}
{{- index $config.data "Auth__ApiKeyOwner" -}}
{{- else if .Release.IsUpgrade -}}
dev
{{- else -}}
admin
{{- end -}}
{{- end -}}

{{/* Keep the mount, both session settings and the name-scoped helper permission in sync.
     Releases upgraded with --reuse-values may predate the trustedCa section. */}}
{{- define "agenthub.trustedCaName" -}}
{{- $root := first . -}}
{{- if ($root.Values.trustedCa | default dict).pem -}}
{{- printf "%s-trusted-ca" $root.Release.Name -}}
{{- else -}}
{{- last . | default "" -}}
{{- end -}}
{{- end -}}

{{/* Refused here too, so that a wrong order fails the upgrade instead of the new backend pod. */}}
{{- define "agenthub.dictationOrder" -}}
{{- $order := dig "dictation" "order" "" .Values.AsMap | toString | lower | nospace -}}
{{- if $order -}}
{{- if eq $order "server,browser" -}}
{{- fail "dictation.order must not put browser after server: audio meant for your service would go to the browser vendor when the service fails" -}}
{{- end -}}
{{- if not (has $order (list "browser" "server" "browser,server")) -}}
{{- fail (printf "dictation.order %q is not one of browser, server or browser,server" $order) -}}
{{- end -}}
{{- if and (contains "server" $order) (not (or (dig "dictation" "endpoint" "" .Values.AsMap) (dig "dictation" "bundled" "enabled" false .Values.AsMap))) -}}
{{- fail "dictation.order names server: set dictation.endpoint or dictation.bundled.enabled" -}}
{{- end -}}
{{- end -}}
{{- $order -}}
{{- end -}}

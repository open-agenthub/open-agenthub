# Sourced before every `openclaw`. OpenClaw reads the .env of a project and takes a name from it only if it is not set yet.
# Compiled code from the folder for temporary files: off. A start takes 0.2 seconds longer.
export JITI_FS_CACHE=false JITI_CACHE=false NODE_DISABLE_COMPILE_CACHE=1
# The defaults of the loader of plugins, as they are without any setting.
export JITI_ALIAS='{}' JITI_NATIVE_MODULES='[]' JITI_TRANSFORM_MODULES='[]' JITI_TSCONFIG_PATHS=false
export TMPDIR="${TMPDIR:-/tmp}"

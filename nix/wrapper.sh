#!@bash@/bin/bash
export PLEICO_SHARE=@out@/share/pleico PLEICO_EXE=@out@/bin/pleico
# Last, so that the user's own tools win.
export PATH="${PATH:+$PATH:}@path@"
# Started inside its own checkout, pleico can develop and deploy itself from there.
if [ -z "${PLEICO_SOURCE-}" ] && grep -qs 'name: "pleico"' package.blood; then
  export PLEICO_SOURCE=$PWD
fi
if [ "${1-}" = claude-service ]; then
  exec @node@/bin/node @service@/server.mjs
fi
exec @out@/libexec/pleico "$@"

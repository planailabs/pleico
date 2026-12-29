# The page in a real browser. Not part of the package, so that a deploy doesn't need Chromium.
{ lib, runCommand, pleico, nodejs_22, ripgrep, git, chromium, makeFontsConf, dejavu_fonts }:
runCommand "pleico-browser-check" {
  src = lib.fileset.toSource { root = ../.; fileset = lib.fileset.unions [ ../test ../web ]; };
  nativeBuildInputs = [ nodejs_22 ripgrep git ];
  PLEICO_BIN = "${pleico}/libexec/pleico";
  PLEICO_CHROMIUM = lib.getExe chromium;
  FONTCONFIG_FILE = makeFontsConf { fontDirectories = [ dejavu_fonts ]; };
} ''
  export HOME=$TMPDIR
  cp -r $src/* .
  ln -s ${pleico.claudeService} claude-service
  node --test test/browser.test.mjs test/*-browser.test.mjs
  touch $out
''

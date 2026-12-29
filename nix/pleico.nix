{ lib, stdenv, stdenvNoCC, blood, sqliteStatic, buildNpmPackage, importNpmLock, nodejs_22, cacert, git, bash, coreutils, gnugrep, ripgrep }:
let
  fs = lib.fileset;
  root = ../.;

  # Blood's packages, pinned by package.lock. After changing dependencies, set the hash to
  # lib.fakeHash, build, and copy the right one from the error.
  bloodDeps = stdenvNoCC.mkDerivation {
    name = "pleico-blood-deps";
    src = fs.toSource { inherit root; fileset = fs.unions [ ../package.blood ../package.lock ../workspace.blood ../vendor ]; };
    nativeBuildInputs = [ blood git cacert ];
    buildPhase = ''
      export HOME=$TMPDIR BLOOD_PKG_CACHE=$out
      blood pkg fetch
      # The Git mirror isn't reproducible, and a verified cache works without it.
      rm -rf $out/git
    '';
    dontInstall = true;
    dontFixup = true;
    outputHashMode = "recursive";
    outputHash = "sha256-E2xfKIbNY/TYDtpd/13v9gLcoiILYZJmMhbTYXKrkcY=";
  };

  # Without the SDK's own copies of Claude Code (300 MB per platform); see findClaude in server.mjs.
  sdk = "node_modules/@anthropic-ai/claude-agent-sdk";
  fullLock = lib.importJSON ../claude-service/package-lock.json;
  lock = fullLock // {
    packages = lib.mapAttrs (name: p: if name == sdk then removeAttrs p [ "optionalDependencies" ] else p)
      (lib.filterAttrs (name: _: !lib.hasPrefix "${sdk}-" name) fullLock.packages);
  };

  claudeService = buildNpmPackage {
    pname = "pleico-claude-service";
    version = "0.1.0";
    # The schema is for the tests.
    src = fs.toSource { inherit root; fileset = fs.union ../src/schema.blood (fs.fileFilter (f: f.hasExt "mjs" || f.hasExt "json") ../claude-service); };
    sourceRoot = "source/claude-service";
    nodejs = nodejs_22;
    npmDeps = importNpmLock { package = lib.importJSON ../claude-service/package.json; packageLock = lock; };
    npmConfigHook = importNpmLock.npmConfigHook;
    npmInstallFlags = [ "--omit=optional" ];
    dontNpmBuild = true;
    doCheck = true;
    checkPhase = "node --test";
    installPhase = ''
      mkdir -p $out
      # The fakes are for the end-to-end tests, which run against this package.
      cp -r server.mjs mcp.mjs push.mjs secrets.mjs speech.mjs states.mjs states-child.mjs states-net.mjs fakes.mjs speech-fakes.mjs package.json node_modules $out/
    '';
  };

  # What tasks read to see how pleico works (source_list, source_read).
  source = fs.toSource {
    inherit root;
    fileset = fs.unions [
      ../AGENTS.md ../DESIGN.md ../README.md ../docs ../flake.nix ../flake.lock ../nix ../package.blood ../package.lock ../workspace.blood ../vendor ../native ../src ../web ../test ../skills
      (fs.fileFilter (f: f.hasExt "mjs" || f.hasExt "json") ../claude-service)
    ];
  };
in
stdenv.mkDerivation {
  pname = "pleico";
  version = "0.1.0";
  # The README has steps that a test follows.
  src = fs.toSource { inherit root; fileset = fs.unions [ ../README.md ../package.blood ../package.lock ../workspace.blood ../vendor ../native ../src ../web ../test ../skills ]; };
  nativeBuildInputs = [ blood ];
  nativeCheckInputs = [ nodejs_22 ripgrep git ];
  env.LIBRARY_PATH = "${sqliteStatic}/lib";

  buildPhase = ''
    runHook preBuild
    export HOME=$TMPDIR/home BLOOD_PKG_CACHE=$TMPDIR/blood-deps
    mkdir -p $HOME
    # Blood only trusts a cache that belongs to the current user.
    cp -r ${bloodDeps} $BLOOD_PKG_CACHE
    chmod -R u+w,go= $BLOOD_PKG_CACHE
    # Which version it is, see version.nix.
    sed -i 's/^const STAMP: str = ""$/const STAMP: str = "${import ./version.nix { inherit lib; }}"/' src/version.blood
    grep -q 'STAMP: str = "0' src/version.blood
    blood --frozen build pleico.main -o pleico
    runHook postBuild
  '';

  doCheck = true;
  checkPhase = ''
    runHook preCheck
    ln -s ${claudeService} claude-service
    blood --frozen test
    # The browser tests skip themselves here; they run in the `browser` flake check.
    PLEICO_BIN=$PWD/pleico node --test test/*.test.mjs
    runHook postCheck
  '';

  installPhase = ''
    runHook preInstall
    install -Dm755 pleico $out/libexec/pleico
    mkdir -p $out/share/pleico
    cp -r web skills $out/share/pleico/
    cp -r ${source} $out/share/pleico/source
    mkdir -p $out/bin
    substitute ${./wrapper.sh} $out/bin/pleico \
      --subst-var out \
      --subst-var-by bash ${bash} \
      --subst-var-by node ${nodejs_22} \
      --subst-var-by service ${claudeService} \
      --subst-var-by path ${lib.makeBinPath [ bash coreutils gnugrep ripgrep git ]}
    chmod +x $out/bin/pleico
    runHook postInstall
  '';

  passthru = { inherit bloodDeps claudeService; };
  meta = { mainProgram = "pleico"; platforms = blood.meta.platforms; };
}

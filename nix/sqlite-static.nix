# Only the static library, so that the linker can't pick the shared one: the binary then needs no
# library path at run time.
{ runCommand, sqlite }:
runCommand "sqlite-static-${sqlite.version}" { } ''
  mkdir -p $out/lib
  cp ${sqlite.out}/lib/libsqlite3.a $out/lib/
''

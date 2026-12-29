# Which program this is: a digest of all that it is compiled from. So the files for other machines have
# the same version as the server exactly if they do the same, and no commit elsewhere changes it.
{ lib }:
let src = lib.fileset.toSource { root = ../.; fileset = lib.fileset.unions [ ../package.blood ../package.lock ../workspace.blood ../vendor ../native ../src ]; };
in "0.1.0-${builtins.substring 0 12 (builtins.hashString "sha256" (builtins.unsafeDiscardStringContext "${src}"))}"

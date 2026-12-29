{
  description = "pleico: a small self-hosting web agent written in Blood";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" "aarch64-darwin" ];
      each = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in {
      packages = each (pkgs: rec {
        blood = pkgs.callPackage ./nix/blood.nix { };
      });
      devShells = each (pkgs: {
        default = pkgs.mkShell {
          packages = [
            self.packages.${pkgs.stdenv.hostPlatform.system}.blood
            pkgs.llvmPackages_19.clang
            pkgs.llvmPackages_19.lld
            pkgs.nodejs_22
            pkgs.git
          ];
        };
      });
    };
}

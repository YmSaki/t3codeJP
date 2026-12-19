interface WorkspacePackage {
  readonly name: string;
  readonly dir: string;
  readonly hasTest: boolean;
  readonly deps: ReadonlyArray<string>;
}

export function readWorkspace(): Array<WorkspacePackage>;

export function splitTestPackages(tested: ReadonlyArray<WorkspacePackage>): {
  bucket1: Array<string>;
  bucket2: Array<string>;
};

export function decide(
  files: ReadonlyArray<string> | null,
  packages: ReadonlyArray<WorkspacePackage>,
  full: boolean,
): {
  affected: Array<string>;
  outputs: {
    typecheck: boolean;
    build: boolean;
    desktop_launch: boolean;
    test: boolean;
    test_2: boolean;
    test_packages: string;
    test_packages_1: string;
    test_packages_2: string;
    test_1_desktop: boolean;
    test_2_desktop: boolean;
    test_mobile: boolean;
    test_web: boolean;
    test_server: boolean;
    rust: boolean;
    release_smoke: boolean;
    mobile_native: boolean;
  };
};

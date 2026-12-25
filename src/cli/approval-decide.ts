function main(): void {
    console.error(
        "Approval decisions are disabled: no authenticated operator identity provider is configured. A local process or typed name is not an auditable human identity.",
    );
    process.exitCode = 1;
}

main();

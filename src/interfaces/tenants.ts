interface TenantInfo {
    requireinvite: boolean;
    requirepayment: boolean;
    maxsatoshi: number;
    minUsernameLength: number;
    maxUsernameLength: number;
    // Free space of an address there, 0 without a limit.
    freeGB: number;
};

export { TenantInfo };
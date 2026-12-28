import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import { credentials } from '@beaver/agent-core/transport/credentials';
import { getErrorMessage, getOTPErrorMessage, isServiceUnavailableError, sendOTP, verifyOTP } from '@beaver/agent-core/transport/otp';

vi.mock('@beaver/agent-core/transport/credentials', () => ({
    credentials: {
        signInWithOtp: vi.fn(async () => ({ error: null })),
        verifyOtp: vi.fn(async () => ({ error: new Error('Expired code') })),
    },
}));

const email = 'fixture@example.invalid';

it.each([undefined, false, true])('only creates an account on explicit opt-in (%s)', async (shouldCreateUser) => {
    await sendOTP(email, shouldCreateUser === undefined ? undefined : { shouldCreateUser });
    expect(credentials.signInWithOtp).toHaveBeenLastCalledWith({
        email, options: { shouldCreateUser: shouldCreateUser === true, data: {} },
    });
});

it('propagates a rejected verification to the sign-in form', async () => {
    await expect(verifyOTP(email, '123456')).rejects.toThrow('Expired code');
});

// The plugin realm creates auth errors, so in a window they are not `instanceof Error`.
it('reads the message of an error created in another realm', () => {
    const foreign = runInNewContext('new Error("Token has expired")') as unknown;
    expect(foreign instanceof Error).toBe(false);
    expect(getErrorMessage(foreign)).toBe('Token has expired');
    expect(getOTPErrorMessage(foreign)).toBe(getOTPErrorMessage(new Error('Token has expired')));
    expect(isServiceUnavailableError(runInNewContext('new Error("JSON.parse: unexpected character")'))).toBe(true);
    expect(getErrorMessage(null)).toBeUndefined();
});

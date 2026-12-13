import { expect, it, vi } from 'vitest';
import { credentials } from '@beaver/agent-core/transport/credentials';
import { sendOTP, verifyOTP } from '@beaver/agent-core/transport/otp';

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

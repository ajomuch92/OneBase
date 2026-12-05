/**
 * An error whose message is safe to show the API caller. Anything else that
 * reaches the router's error handler is logged and answered with a generic
 * 500, so driver/SQL messages never leak. Throw this from collection hooks
 * to reject a request with your own message.
 */
export class ApiError extends Error {
  constructor(message: string, public status = 400) { super(message) }
}

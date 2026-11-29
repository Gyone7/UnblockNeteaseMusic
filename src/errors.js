'use strict'

// Small, dependency-free error contract shared by admin-facing code. It gives
// callers a stable machine-readable code instead of relying on Chinese error
// strings, while preserving the original message for logs and UI detail.
const ERROR_CODES = Object.freeze({
	BAD_REQUEST: 'BAD_REQUEST',
	UNAUTHORIZED: 'UNAUTHORIZED',
	FORBIDDEN: 'FORBIDDEN',
	NOT_FOUND: 'NOT_FOUND',
	CONFLICT: 'CONFLICT',
	PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
	RATE_LIMITED: 'RATE_LIMITED',
	UPSTREAM_TIMEOUT: 'UPSTREAM_TIMEOUT',
	UPSTREAM_UNAVAILABLE: 'UPSTREAM_UNAVAILABLE',
	SOURCE_NOT_FOUND: 'SOURCE_NOT_FOUND',
	SOURCE_INVALID: 'SOURCE_INVALID',
	NO_ACTIVE_SOURCE: 'NO_ACTIVE_SOURCE',
	PLAYBACK_FAILED: 'PLAYBACK_FAILED',
	INTERNAL: 'INTERNAL',
})

const HTTP_STATUS = Object.freeze({
	BAD_REQUEST: 400,
	UNAUTHORIZED: 401,
	FORBIDDEN: 403,
	NOT_FOUND: 404,
	CONFLICT: 409,
	PAYLOAD_TOO_LARGE: 413,
	RATE_LIMITED: 429,
	UPSTREAM_TIMEOUT: 504,
	UPSTREAM_UNAVAILABLE: 502,
	SOURCE_NOT_FOUND: 404,
	SOURCE_INVALID: 422,
	NO_ACTIVE_SOURCE: 409,
	PLAYBACK_FAILED: 502,
	INTERNAL: 500,
})

class AppError extends Error {
	constructor(code, message, options) {
		super(message || code || 'unknown error')
		const opts = options || {}
		this.name = 'AppError'
		this.code = ERROR_CODES[code] ? code : ERROR_CODES.INTERNAL
		this.status = HTTP_STATUS[this.code] || 500
		this.details = opts.details == null ? null : opts.details
		this.cause = opts.cause
	}
}

const isAppError = error => Boolean(error && error.name === 'AppError' && error.code)

const statusOf = code => HTTP_STATUS[code] || 500

const normalize = (error, fallback) => {
	if (isAppError(error)) return error
	const status = Number(error && error.status)
	const code = fallback || (
		status === 400 || error && error.name === 'SyntaxError' ? ERROR_CODES.BAD_REQUEST
			: status === 401 ? ERROR_CODES.UNAUTHORIZED
				: status === 403 ? ERROR_CODES.FORBIDDEN
					: status === 404 ? ERROR_CODES.NOT_FOUND
						: status === 409 ? ERROR_CODES.CONFLICT
							: status === 413 || error && error.code === 'PAYLOAD_TOO_LARGE' ? ERROR_CODES.PAYLOAD_TOO_LARGE
								: status === 429 ? ERROR_CODES.RATE_LIMITED
									: ERROR_CODES.INTERNAL
	)
	const normalized = new AppError(code, (error && error.message) || String(error || 'unknown error'), { cause: error })
	if (status >= 400 && status <= 599) normalized.status = status
	return normalized
}

const toPublic = error => {
	const normalized = normalize(error)
	return {
		ok: false,
		code: normalized.code,
		status: normalized.status,
		error: normalized.message,
	}
}

module.exports = { ERROR_CODES, HTTP_STATUS, AppError, isAppError, statusOf, normalize, toPublic }

'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const errors = require('../src/errors')

test('AppError maps a known code to a stable HTTP status', () => {
	const error = new errors.AppError('SOURCE_INVALID', '音源格式错误')
	assert.equal(error.code, 'SOURCE_INVALID')
	assert.equal(error.status, 422)
	assert.equal(errors.isAppError(error), true)
})

test('unknown codes fall back to INTERNAL rather than throwing', () => {
	const error = new errors.AppError('NOT_REAL', 'boom')
	assert.equal(error.code, 'INTERNAL')
	assert.equal(error.status, 500)
})

test('SyntaxError is normalized as bad request', () => {
	const error = errors.normalize(new SyntaxError('Unexpected token'))
	assert.equal(error.code, 'BAD_REQUEST')
	assert.equal(error.status, 400)
})

test('ordinary HTTP errors preserve their status and public code', () => {
	for (const [status, code] of [[400, 'BAD_REQUEST'], [401, 'UNAUTHORIZED'], [403, 'FORBIDDEN'], [404, 'NOT_FOUND'], [409, 'CONFLICT'], [413, 'PAYLOAD_TOO_LARGE'], [429, 'RATE_LIMITED']]) {
		const error = Object.assign(new Error('request failed'), { status })
		assert.equal(errors.toPublic(error).status, status)
		assert.equal(errors.toPublic(error).code, code)
	}
})

test('toPublic never leaks a stack', () => {
	const result = errors.toPublic(new Error('internal detail'))
	assert.equal(result.ok, false)
	assert.equal(result.code, 'INTERNAL')
	assert.equal(result.status, 500)
	assert.equal(result.error, 'internal detail')
	assert.equal(Object.prototype.hasOwnProperty.call(result, 'stack'), false)
})

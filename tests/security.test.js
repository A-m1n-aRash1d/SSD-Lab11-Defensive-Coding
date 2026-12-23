// Run the same tests against "unsafe" (before) or "secure" (after)
const fs = require('fs')
const path = require('path')
const ejs = require('ejs')

const TARGET = (process.env.TARGET || 'secure').trim()
const ROOT = path.join(__dirname, '..', TARGET)

// Fake database and libraries, so no real server or database is needed
let db, handler
beforeEach(() => {
  jest.resetModules()
  const Product = jest.fn()
  Product.find = jest.fn()
  db = {
    Sequelize: { Op: { like: 'like' } },
    sequelize: { query: jest.fn().mockResolvedValue([]) },
    Product,
    User: { find: jest.fn(), findAll: jest.fn().mockResolvedValue([]) }
  }
  jest.doMock(path.join(ROOT, 'models'), () => db)
  for (const name of ['bcrypt', 'mathjs', 'libxmljs', 'node-serialize']) {
    jest.doMock(name, () => ({}), { virtual: true })
  }
  handler = require(path.join(ROOT, 'core', 'appHandler'))
  jest.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => jest.restoreAllMocks())

// Wait for the database promises inside the handler to finish
const wait = () => new Promise((resolve) => setImmediate(resolve))

function fakeRes() {
  const res = { render: jest.fn(), redirect: jest.fn(), send: jest.fn(), json: jest.fn() }
  res.status = jest.fn(() => res)
  return res
}

const goodProduct = { id: '1', code: 'USB-01', name: 'USB Cable', description: 'One metre cable', tags: 'usb' }

async function submitProduct(body, save = jest.fn().mockResolvedValue(true)) {
  const product = { save }
  db.Product.find.mockResolvedValue(product)
  const req = { body: { ...body }, flash: jest.fn() }
  const res = fakeRes()
  handler.modifyProductSubmit(req, res)
  await wait()
  return { product, req, res }
}

describe(`${TARGET} code`, () => {
  test('Fix 1 parameterized query: injection text is not placed in the SQL', async () => {
    const attack = "' OR '1'='1"
    handler.userSearch({ body: { login: attack }, flash: jest.fn() }, fakeRes())
    await wait()
    const [sql, options] = db.sequelize.query.mock.calls[0]
    expect(sql).not.toContain(attack)
    expect(options.replacements).toEqual([attack])
  })

  test('Fix 2 sanitization: extra spaces and control characters are removed', async () => {
    const { product } = await submitProduct({ ...goodProduct, name: '  USB \u0000  Cable  ' })
    expect(product.name).toBe('USB Cable')
  })

  test.each([
    ['empty name', { name: '' }],
    ['script in code', { code: '<script>' }],
    ['201 character description', { description: 'a'.repeat(201) }],
  ])('Fix 3 validation: %s never reaches the database', async (label, change) => {
    await submitProduct({ ...goodProduct, ...change })
    expect(db.Product.find).not.toHaveBeenCalled()
  })

  test('Fix 3 validation: a correct product is still saved', async () => {
    const { product } = await submitProduct(goodProduct)
    expect(product.save).toHaveBeenCalled()
  })

  test('Fix 4 error handling: database details are not shown to the user', async () => {
    const save = jest.fn().mockRejectedValue(new Error('SQLITE_ERROR secret table'))
    const { req } = await submitProduct(goodProduct, save)
    const messages = req.flash.mock.calls.map((call) => String(call[1])).join(' ')
    expect(messages).not.toContain('secret')
  })

  test('Fix 5 fail-safe default: user 1 cannot edit user 2', async () => {
    const victim = { email: 'victim@shop.com', save: jest.fn().mockResolvedValue() }
    db.User.find.mockResolvedValue(victim)
    const req = {
      user: { id: 1 },
      body: { id: '2', name: 'Hacker', email: 'hacker@evil.com', password: '' },
      flash: jest.fn()
    }
    const res = fakeRes()
    handler.userEditSubmit(req, res)
    await wait()
    expect(victim.email).toBe('victim@shop.com')
    expect(victim.save).not.toHaveBeenCalled()
  })

  test('Fix 6 least privilege: a normal user cannot list all users', async () => {
    const res = fakeRes()
    handler.listUsersAPI({ user: { role: 'user' } }, res)
    await wait()
    expect(res.status).toHaveBeenCalledWith(403)
    expect(db.User.findAll).not.toHaveBeenCalled()
  })

  test('Fix 6 least privilege: admin gets only the needed columns', async () => {
    handler.listUsersAPI({ user: { role: 'admin' } }, fakeRes())
    await wait()
    const options = db.User.findAll.mock.calls[0][0]
    expect(options.attributes).toEqual(['id', 'name', 'login', 'email'])
  })

  test('Fix 7 output encoding: script text is shown as text, not run', () => {
    const attack = '<script>alert(1)</script>'
    const template = fs.readFileSync(path.join(ROOT, 'views', 'app', 'products.ejs'), 'utf8')
      .replace(/<% include .*?%>/g, '') // header and footer files are not needed here
    const html = ejs.render(template, {
      messages: {},
      output: {
        searchTerm: attack,
        products: [{ id: 1, name: attack, code: attack, tags: attack, description: attack }]
      }
    })
    expect(html).not.toContain(attack)
  })
})

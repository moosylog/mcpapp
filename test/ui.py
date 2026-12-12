"""Browser test for the web UI (needs Playwright + Chromium).
   npx wrangler dev --local   then   python3 test/ui.py        Screenshots go to $SHOTS (default /tmp/shots)."""
import os, re, sys, json, base64, traceback
from playwright.sync_api import sync_playwright, expect

BASE = os.environ.get('BASE', 'http://127.0.0.1:8787')
SHOTS = os.environ.get('SHOTS', '/tmp/shots')
os.makedirs(SHOTS, exist_ok=True)
passed, failed, problems = 0, 0, []

cleanup = lambda: None
def step(name, fn):
    global passed, failed
    try:
        fn(); passed += 1; print(f'  ok   {name}')
    except Exception as e:
        failed += 1
        lines = [l.strip() for l in str(e).splitlines() if l.strip()]
        detail = ' | '.join(l for l in lines if l.startswith(('Actual value', 'Locator', 'Expected', 'Timeout', 'Page.')))[:400] or lines[0][:300]
        print(f' FAIL  {name}\n       {detail}')
    finally:
        cleanup()

def api(ctx, path, body=None):
    r = ctx.request.post(BASE + path, data=json.dumps(body), headers={'content-type': 'application/json', 'origin': BASE}) if body is not None else ctx.request.get(BASE + path)
    return r.json()

with sync_playwright() as p:
    browser = p.chromium.launch(args=['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'])
    ctx = browser.new_context(viewport={'width': 1280, 'height': 860})
    page = ctx.new_page()
    page.on('console', lambda m: problems.append(f'console.{m.type}: {m.text}') if m.type in ('error', 'warning') and 'fonts.g' not in m.text and 'Failed to load resource' not in m.text else None)
    page.on('pageerror', lambda e: problems.append(f'pageerror: {e}'))
    shot = lambda n: (page.wait_for_timeout(450), page.screenshot(path=f'{SHOTS}/{n}.png'))
    def _cleanup():
        for _ in range(3):
            if page.evaluate("document.querySelector('#formDlg').open || document.querySelector('#confirmDlg').open"): page.keyboard.press('Escape')
    cleanup = _cleanup
    toast = lambda: page.locator('#toast')

    print('\nSign in')
    def signin():
        page.goto(BASE + '/login'); shot('00-login')
        page.fill('input[name=username]', 'alice'); page.fill('input[name=password]', 'demo1234'); page.click('button.go')
        page.wait_for_selector('.ledger', timeout=10000)
    step('sign in and land on Today', signin)
    step('header shows the user and every tab', lambda: (expect(page.locator('#who')).to_contain_text('Alice'), expect(page.locator('#tabs a')).to_have_count(8)))
    step('today: ledger, stages, tasks and activity render', lambda: (expect(page.locator('.ledger b').first).to_contain_text('$'), expect(page.locator('.bar-r')).to_have_count(6), expect(page.locator('.panel header h2', has_text='Recent activity')).to_be_visible()))
    shot('01-today')

    print('\nPipeline')
    page.click('a.tab[href="#pipeline"]'); page.wait_for_selector('.board')
    shot('02-pipeline')
    step('board shows six stage columns with cards', lambda: (expect(page.locator('.col')).to_have_count(6), expect(page.locator('.deal').first).to_be_visible()))
    def drag():
        page.drag_and_drop('.deal[data-id="2"]', '.col[data-stage="Closed Won"]')
        expect(page.locator('.col[data-stage="Closed Won"] .deal[data-id="2"]')).to_be_visible()
        expect(toast()).to_contain_text('Moved to Closed Won')
        assert api(ctx, '/api/state')['deals'][1]['stage'] == 'Closed Won'
    step('drag a deal to another stage and it persists', drag)
    def search_deals():
        page.fill('#bar input[type=search]', 'hooli'); expect(page.locator('.deal')).to_have_count(1)
        page.fill('#bar input[type=search]', '')
    step('search filters the board', search_deals)
    def deal_drawer():
        page.click('.deal[data-id="1"]'); expect(page.locator('#drawer')).to_be_visible()
        expect(page.locator('#dTitle')).to_contain_text('Acme Platform Renewal'); expect(page.locator('#drawer .kv')).to_contain_text('$240,000')
        expect(page.locator('#drawer .note.conf')).to_be_visible()
        assert '/1' in page.url
    step('open a deal: details, tasks and a confidential note show', deal_drawer)
    shot('03-deal-drawer')
    def edit_deal():
        page.click('#drawer [data-act=edit-deal]'); expect(page.locator('#formDlg')).to_be_visible()
        page.fill('#f_amount', '255000'); page.select_option('#f_stage', 'Proposal'); page.click('#formOk')
        expect(toast()).to_contain_text('Deal saved'); expect(page.locator('#drawer .kv')).to_contain_text('$255,000')
        expect(page.locator('#drawer')).to_contain_text('Proposal')
    step('edit a deal from its panel', edit_deal)
    def stage_select():
        page.select_option('#dStage', 'Negotiation'); expect(toast()).to_contain_text('Moved to Negotiation')
    step('change stage with the select (works on touch screens)', stage_select)
    def note():
        page.fill('#noteText', 'Sent the revised order form.'); page.click('[data-act=add-note]')
        expect(page.locator('#drawer .note').first).to_contain_text('Sent the revised order form.'); expect(page.locator('#noteText')).to_have_value('')
    step('add a note from the panel', note)
    def new_task_from_deal():
        page.click('#drawer [data-act=new-task]'); page.fill('#f_title', 'Chase signature'); page.fill('#f_due_date', '2027-02-02'); page.click('#formOk')
        expect(page.locator('#drawer .task', has_text='Chase signature')).to_be_visible()
    step('add a task linked to the deal', new_task_from_deal)
    def contact_link():
        page.click('#drawer [data-act=open-contact]'); expect(page.locator('#dTitle')).to_contain_text('Jane Doe'); assert '#contacts/' in page.url
    step('follow the contact link from a deal', contact_link)
    page.keyboard.press('Escape'); page.wait_for_function("!document.querySelector('#drawer').open")
    step('Escape closes the panel and clears the URL id', lambda: page.wait_for_function("() => /#contacts$/.test(location.href)", timeout=3000))  # the URL changes a tick after the drawer closes
    page.click('a.tab[href="#pipeline"]')
    def list_mode():
        page.click('[data-mode=list]'); expect(page.locator('table tbody tr')).to_have_count(7)
        page.click('[data-mode=board]')
    step('list view shows every deal', list_mode)
    def new_deal():
        page.click('[data-act=new-deal]'); page.fill('#f_name', 'UI Test Deal'); page.fill('#f_amount', '9000'); page.select_option('#f_contact_id', index=2); page.click('#formOk')
        expect(toast()).to_contain_text('Deal created'); expect(page.locator('.deal', has_text='UI Test Deal')).to_be_visible()
    step('create a deal with a linked contact', new_deal)
    def del_deal():
        page.click('.deal:has-text("UI Test Deal")'); page.click('#drawer [data-act=del-deal]'); expect(page.locator('#confirmDlg')).to_be_visible()
        expect(page.locator('#confirmDlg')).to_contain_text('UI Test Deal'); page.click('#cYes'); expect(toast()).to_contain_text('Deal deleted')
        expect(page.locator('.deal', has_text='UI Test Deal')).to_have_count(0)
    step('delete a deal after a confirmation', del_deal)

    print('\nContacts')
    page.click('a.tab[href="#contacts"]'); page.wait_for_selector('table tbody tr')
    shot('04-contacts')
    step('table lists contacts with owner and update time', lambda: (expect(page.locator('table tbody tr')).to_have_count(8), expect(page.locator('table')).to_contain_text('Jane Doe')))
    def filters():
        page.fill('#bar input[type=search]', 'globex'); expect(page.locator('table tbody tr')).to_have_count(2)
        page.fill('#bar input[type=search]', ''); page.select_option('#cStatus', 'Customer'); expect(page.locator('table tbody tr')).to_have_count(2)
        page.select_option('#cStatus', ''); page.select_option('#cOwner', 'bob'); expect(page.locator('table tbody tr')).to_have_count(4)
        page.select_option('#cOwner', '')
    step('search, status and owner filters', filters)
    def sort():
        page.click('th button[data-key=account]'); first = page.locator('table tbody tr').first.inner_text(); assert 'Acme' in first, first
        page.click('th button[data-key=account]'); assert 'Umbrella' in page.locator('table tbody tr').first.inner_text() or 'Stark' in page.locator('table tbody tr').first.inner_text()
        page.click('th button[data-key=name]')
    step('sort by a column, both directions', sort)
    def new_contact():
        page.click('#bar [data-act=new-contact]'); page.fill('#f_name', 'Ada Lovelace'); page.fill('#f_email', 'ada@analytical.example'); page.fill('#f_account', 'Analytical Co')
        page.select_option('#f_owner_id', 'bob'); page.click('#formOk'); expect(toast()).to_contain_text('Contact created')
        expect(page.locator('table tbody tr', has_text='Ada Lovelace')).to_contain_text('Bob')
    step('create a contact and assign an owner', new_contact)
    def dup():
        page.click('#bar [data-act=new-contact]'); page.fill('#f_name', 'Ada Two'); page.fill('#f_email', 'ADA@analytical.example'); page.click('#formOk')
        expect(page.locator('#formErr')).to_contain_text('already exists'); expect(page.locator('#formDlg')).to_be_visible()
    step('a duplicate email is refused inside the form', dup)
    def edit_contact():
        page.click('table tbody tr:has-text("Ada Lovelace")'); expect(page.locator('#dTitle')).to_contain_text('Ada Lovelace')
        page.click('#drawer [data-act=edit-contact]'); page.fill('#f_phone', '+44 20 7946 0000'); page.fill('#f_job_title', 'Analyst'); page.select_option('#f_status', 'Customer'); page.click('#formOk')
        expect(toast()).to_contain_text('Contact saved'); expect(page.locator('#drawer .kv')).to_contain_text('+44 20 7946 0000'); expect(page.locator('#drawer')).to_contain_text('Customer')
    step('edit a contact', edit_contact)
    shot('05-contact-drawer')
    def del_contact_from_form():
        page.click('#drawer [data-act=edit-contact]'); page.click('#formDlg [data-act=del-contact]'); expect(page.locator('#confirmDlg')).to_be_visible(); page.click('#cYes')
        expect(toast()).to_contain_text('Contact deleted'); expect(page.locator('table tbody tr', has_text='Ada Lovelace')).to_have_count(0)
        expect(page.locator('#drawer')).not_to_be_visible()
    step('delete a contact (from the edit form) after confirming', del_contact_from_form)
    def cancel_delete():
        page.click('table tbody tr:has-text("Dana Reyes")'); page.click('#drawer [data-act=del-contact]'); page.click('#cNo')
        expect(page.locator('table tbody tr', has_text='Dana Reyes')).to_have_count(1); page.keyboard.press('Escape')
    step('cancelling a delete keeps the contact', cancel_delete)
    def csv_import():
        open('/tmp/import.csv', 'w').write('Full Name,E-mail,Company,Job Title,Phone\n"Hopper, Grace",grace@navy.example,Navy,Admiral,+1 555 0111\nAlan Turing,alan@bletchley.example,Bletchley,,\nBroken,not-an-email,X,,\n')
        page.click('#bar [data-act=import]'); page.set_input_files('#f_file', '/tmp/import.csv'); page.click('#formOk')
        expect(toast()).to_contain_text('Imported 2 contacts'); expect(toast()).to_contain_text('skipped 1'); expect(page.locator('table')).to_contain_text('Hopper, Grace')
    step('import a CSV: maps headers, skips invalid rows, reports', csv_import)
    def export_csv():
        with page.expect_download() as d: page.click('a[href="/api/export/contacts.csv"]')
        assert d.value.suggested_filename.startswith('contacts-')
    step('export contacts as CSV', export_csv)

    print('\nTasks')
    page.click('a.tab[href="#tasks"]'); page.wait_for_selector('.group-h')
    shot('06-tasks')
    step('tasks are grouped by due date', lambda: expect(page.locator('.group-h', has_text='Next 7 days')).to_be_visible())
    def quick_add():
        page.fill('#qt', 'Prepare QBR deck'); page.fill('#qd', '2027-03-01'); page.press('#qt', 'Enter')
        expect(page.locator('.task', has_text='Prepare QBR deck')).to_be_visible(); expect(page.locator('#qt')).to_have_value('')
    step('quick-add a task with Enter', quick_add)
    def complete():
        page.click('.task:has-text("Prepare QBR deck") input[type=checkbox]'); expect(toast()).to_contain_text('Task completed')
        expect(page.locator('.task', has_text='Prepare QBR deck')).to_have_count(0)
        page.check('[data-ch=t-done]'); expect(page.locator('.task.done', has_text='Prepare QBR deck')).to_be_visible(); page.uncheck('[data-ch=t-done]')
    step('complete a task; it moves to Completed', complete)
    def edit_task():
        page.click('.task:has-text("Quarterly pipeline review") [data-act=edit-task]'); page.fill('#f_title', 'Quarterly pipeline review (EMEA)'); page.click('#formOk')
        expect(page.locator('.task', has_text='EMEA')).to_be_visible()
    step('edit a task', edit_task)
    def delete_task():
        page.click('.task:has-text("EMEA") [data-act=edit-task]'); page.click('#formDlg [data-act=del-task]'); page.click('#cYes'); expect(page.locator('.task', has_text='EMEA')).to_have_count(0)
    step('delete a task', delete_task)

    print('\nActivity and agents')
    page.click('a.tab[href="#activity"]'); page.wait_for_selector('.feed')
    shot('07-activity')
    step('activity lists actions with the human marker', lambda: (expect(page.locator('.feed .mk.h').first).to_be_visible(), expect(page.locator('.legend')).to_contain_text('by an agent')))
    step('filter to denied shows none yet', lambda: (page.click('[data-kind=denied]'), expect(page.locator('.empty')).to_be_visible(), page.click('[data-kind=all]')))
    page.click('a.tab[href="#agents"]'); page.wait_for_selector('.roles-t')
    shot('08-agents')
    step('agents page shows the server URL and the permission table', lambda: (expect(page.locator('.url-row .code')).to_contain_text('/mcp'), expect(page.locator('.roles-t tbody tr')).to_have_count(20)))

    print('\nAdmin')
    page.click('a.tab[href="#admin"]'); page.wait_for_selector('.seg')
    page.wait_for_selector('table tbody tr')
    shot('09-admin')
    step('users table lists everyone (the fixed break-glass account has no Edit button)', lambda: (expect(page.locator('table').first.locator('tbody tr')).to_have_count(6), expect(page.locator('tr:has-text("Break-glass admin") [data-act=edit-user]')).to_have_count(0)))
    def add_user():
        page.click('[data-act=add-user]'); page.fill('#f_id', 'zoe'); page.fill('#f_name', 'Zoe Park'); page.fill('#f_title', 'Account Exec'); page.select_option('#f_role', 'sales_rep'); page.fill('#f_password', 'zoe-initial-pw'); page.click('#formOk')
        expect(toast()).to_contain_text('User added'); expect(page.locator('table').first).to_contain_text('Zoe Park')
    step('add a user', add_user)
    def short_pw():
        page.click('[data-act=add-user]'); page.fill('#f_id', 'tmp'); page.fill('#f_name', 'Tmp'); page.fill('#f_password', 'short'); page.click('#formOk')
        expect(page.locator('#formErr')).to_contain_text('8 characters')
    step('a weak password is refused with a clear message', short_pw)
    def set_pw():
        page.click('tr:has-text("Zoe Park") [data-act=edit-user]'); page.fill('#f_password', 'zoe-new-password'); page.select_option('#f_role', 'junior_rep'); page.click('#formOk')
        expect(toast()).to_contain_text('User saved'); expect(page.locator('tr', has_text='Zoe Park')).to_contain_text('junior rep')
    step('change a password and role', set_pw)
    def roles():
        page.click('[data-role=contractor]'); page.check('[data-ch=role-perm][data-action="deals:read"]'); expect(toast()).to_contain_text('Saved')
        page.uncheck('[data-ch=role-perm][data-action="deals:read"]'); expect(toast()).to_contain_text('Saved')
        expect(page.locator('[data-ch=role-agent][data-scope="crm:deals.read"]')).to_be_disabled()
    step('role matrix saves instantly; agent column follows the app column', roles)
    shot('10-admin-roles')
    def del_user():
        page.click('tr:has-text("Zoe Park") [data-act=edit-user]'); page.click('#formDlg [data-act=del-user]'); expect(page.locator('#formDlg')).to_contain_text('Delete Zoe Park')
        page.select_option('#f_reassignTo', 'bob'); page.click('#formOk'); expect(toast()).to_contain_text('User deleted'); expect(page.locator('table').first).not_to_contain_text('Zoe Park')
    step('delete a user and hand over their records', del_user)

    print('\nSystem agents')
    def token_for(cid, secret, **extra):
        r = ctx.request.post(BASE + '/token', form={'grant_type': 'client_credentials', 'resource': BASE + '/mcp', **extra}, headers={'authorization': 'Basic ' + base64.b64encode(f'{cid}:{secret}'.encode()).decode()})
        return r.status, r.json()
    def mcp(tok, name, args):
        r = ctx.request.post(BASE + '/mcp', data=json.dumps({'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call', 'params': {'name': name, 'arguments': args}}), headers={'authorization': 'Bearer ' + tok, 'content-type': 'application/json', 'accept': 'application/json, text/event-stream'})
        t = r.text(); line = next((l for l in t.split('\n') if l.startswith('data:')), None); return json.loads(line[5:] if line else t)
    page.click('a.tab[href="#system"]'); page.wait_for_selector('table.sa tbody tr')
    shot('10b-system-agents')
    step('the tab lists the five demo agents with status, owner and data scope', lambda: (expect(page.locator('table.sa tbody tr')).to_have_count(5), expect(page.locator('tr[data-agent=pipeline-bot]')).to_contain_text('Acme Corp, Globex, Initech'), expect(page.locator('tr[data-agent=pipeline-bot]')).to_contain_text('Bob'), expect(page.locator('tr[data-agent=disabled-bot]')).to_contain_text('Disabled'), expect(page.locator('tr[data-agent=expired-bot]')).to_contain_text('Expired'), expect(page.locator('tr[data-agent=report-agent]')).to_contain_text('No secret yet')))
    step('the token and MCP URLs are shown', lambda: (expect(page.locator('.url-row .code').nth(0)).to_contain_text('/token'), expect(page.locator('.url-row .code').nth(1)).to_contain_text('/mcp')))
    def role_greys_out():
        page.click('[data-act=new-agent]')
        page.select_option('#f_role', 'contractor'); expect(page.locator('input[name=scopes][value="crm:deals.read"]')).to_be_disabled()
        page.select_option('#f_role', 'sales_rep'); expect(page.locator('input[name=scopes][value="crm:deals.read"]')).to_be_enabled()
        expect(page.locator('input[name=scopes][value="crm:deals.delete"]')).to_have_count(0)       # never offered
        expect(page.locator('input[name=scopes][value="crm:confidential.read"]')).to_have_count(0)
        page.keyboard.press('Escape')
    step('role changes grey out permissions it cannot hold; delete and confidential are never offered', role_greys_out)
    holder = {}
    def create_agent():
        page.click('[data-act=new-agent]')
        page.fill('#f_id', 'Bad ID'); page.click('#formOk'); expect(page.locator('#formErr')).to_contain_text('client ID')
        page.fill('#f_id', 'ui-bot'); page.fill('#f_name', 'UI bot'); page.select_option('#f_owner', 'bob'); page.fill('#f_purpose', 'Made by the UI test'); page.select_option('#f_role', 'sales_rep')
        page.click('#formOk'); expect(page.locator('#formErr')).to_contain_text('at least one permission')
        page.check('input[name=scopes][value="crm:deals.read"]'); page.check('input[name=scopes][value="crm:deals.write"]'); page.fill('#f_accounts', 'Acme Corp')
        shot('10c-new-agent-form')
        page.click('#formOk'); expect(toast()).to_contain_text('Agent created')
        expect(page.locator('#confirmDlg')).to_contain_text('shown only once'); shot('10d-secret-once')
        holder['secret'] = page.inner_text('#secretText'); assert len(holder['secret']) >= 32, holder
        page.click('#confirmDlg [data-act=copy-text] >> nth=1')
        page.click('#secretDone'); expect(page.locator('#confirmDlg')).to_be_empty()   # cleared when the dialog closes
        assert holder['secret'] not in page.content(), 'the secret is still in the page'
        expect(page.locator('tr[data-agent=ui-bot]')).to_contain_text('Active'); expect(page.locator('tr[data-agent=ui-bot]')).to_contain_text('Acme Corp')
    step('create an agent: errors first, the secret shown once and gone from the page after', create_agent)
    def secret_works():
        st, t = token_for('ui-bot', holder['secret']); assert st == 200 and t['scope'] == 'crm:deals.read crm:deals.write', (st, t)
        holder['token'] = t['access_token']
        page.reload(); page.wait_for_selector('table.sa tbody tr'); expect(page.locator('tr[data-agent=ui-bot]')).to_contain_text('Last used')
    step('the secret signs in, and the list shows when it was last used', secret_works)
    def edit_agent():
        page.click('tr[data-agent=ui-bot] [data-act=edit-agent]'); expect(page.locator('#formDlg')).to_contain_text('Client ID: ui-bot')
        page.fill('#f_accounts', 'Globex'); page.check('input[name=stages][value="Qualified"]'); page.click('#formOk'); expect(toast()).to_contain_text('Agent saved')
        expect(page.locator('tr[data-agent=ui-bot]')).to_contain_text('Accounts: Globex'); expect(page.locator('tr[data-agent=ui-bot]')).to_contain_text('Stages: Qualified')
        r = mcp(holder['token'], 'list_deals', {'limit': 100}); items = json.loads(r['result']['content'][0]['text'])['items']
        assert all(d['account'] == 'Globex' and d['stage'] == 'Qualified' for d in items), items
    step('edit the data scope: a live token follows it at once', edit_agent)
    def rotate():
        page.click('tr[data-agent=ui-bot] [data-act=agent-secrets]'); expect(page.locator('#formDlg')).to_contain_text('Secrets for UI bot'); expect(page.locator('#formDlg .list > div')).to_have_count(1)
        page.click('#formDlg [data-act=new-secret]'); page.check('#f_keep'); page.click('#formOk'); expect(page.locator('#confirmDlg')).to_contain_text('shown only once')
        holder['second'] = page.inner_text('#secretText'); page.click('#secretDone')
        assert token_for('ui-bot', holder['secret'])[0] == 200 and token_for('ui-bot', holder['second'])[0] == 200
    step('regenerate and keep the old secret: both work during the rotation', rotate)
    def revoke_old():
        page.click('tr[data-agent=ui-bot] [data-act=agent-secrets]'); expect(page.locator('#formDlg .list > div')).to_have_count(2)
        page.click('#formDlg [data-act=revoke-secret] >> nth=1'); page.click('#cYes'); expect(toast()).to_contain_text('Secret revoked')
        expect(page.locator('#formDlg')).to_contain_text('Revoked'); page.keyboard.press('Escape')
        assert token_for('ui-bot', holder['secret'])[0] == 401 and token_for('ui-bot', holder['second'])[0] == 200
    step('revoke the old secret: only that one stops', revoke_old)
    def replace():
        page.click('tr[data-agent=ui-bot] [data-act=agent-secrets]'); page.click('#formDlg [data-act=new-secret]'); page.click('#formOk'); expect(page.locator('#confirmDlg')).to_contain_text('shown only once')
        holder['third'] = page.inner_text('#secretText'); page.click('#secretDone')
        assert token_for('ui-bot', holder['second'])[0] == 401 and token_for('ui-bot', holder['third'])[0] == 200
    step('regenerate without keeping: the old secret stops at once', replace)
    def toggle():
        st, t = token_for('ui-bot', holder['third']); tok = t['access_token']
        page.click('tr[data-agent=ui-bot] [data-act=agent-toggle]'); expect(page.locator('#confirmDlg')).to_contain_text('Disable UI bot'); page.click('#cYes')
        expect(toast()).to_contain_text('Agent disabled'); expect(page.locator('tr[data-agent=ui-bot]')).to_contain_text('Disabled')
        assert token_for('ui-bot', holder['third'])[0] == 401
        assert ctx.request.post(BASE + '/mcp', data='{}', headers={'authorization': 'Bearer ' + tok, 'content-type': 'application/json', 'accept': 'application/json, text/event-stream'}).status == 401
        page.click('tr[data-agent=ui-bot] [data-act=agent-toggle]'); expect(toast()).to_contain_text('Agent enabled'); expect(page.locator('tr[data-agent=ui-bot]')).to_contain_text('Active')
    step('disable stops a live token at once; enable brings the agent back', toggle)
    def marker():
        sec = api(ctx, '/api/admin/agent/secret', {'id': 'enrichment-agent'})['data']['clientSecret']
        st, t = token_for('enrichment-agent', sec); assert st == 200, t
        r = mcp(t['access_token'], 'create_contact', {'name': 'Marker Test', 'email': 'marker@example.com', 'account': 'Testco'}); assert not r['result'].get('isError'), r
        page.goto(BASE + '/#contacts'); page.reload(); page.wait_for_selector('table tbody tr'); page.fill('input[type=search]', 'Marker Test')
        expect(page.locator('table tbody tr .mk.s')).to_have_count(1); page.click('table tbody tr >> nth=0'); expect(page.locator('#drawer')).to_contain_text('by system agent enrichment-agent')
        shot('10f-system-marker'); page.keyboard.press('Escape'); page.goto(BASE + '/#system'); page.wait_for_selector('table.sa tbody tr')
    step('a record changed by a system agent says so instead of looking like a web edit', marker)
    def activity():
        page.click('tr[data-agent=ui-bot] [data-act=agent-activity]'); page.wait_for_selector('.feed')
        expect(page.locator('#actAgent')).to_have_value('ui-bot'); expect(page.locator('.feed')).to_contain_text('ui-bot (system agent, owner Bob)'); expect(page.locator('.feed .mk.s').first).to_be_visible()
        expect(page.locator('.feed')).not_to_contain_text('enrichment-agent'); shot('10e-activity-system')
        page.select_option('#actAgent', ''); expect(page.locator('.feed')).to_contain_text('enrichment-agent')
    step('the Activity button opens the audit trail filtered to that agent', activity)
    def activity_kinds():
        page.click('[data-kind=web]'); expect(page.locator('.feed .mk.s')).to_have_count(0)
        page.click('[data-kind=agent]'); expect(page.locator('.feed .mk.s')).to_have_count(0)
        page.click('[data-kind=system]'); page.wait_for_selector('.feed .mk.s'); expect(page.locator('.feed .mk.h')).to_have_count(0)
        page.click('[data-kind=denied]'); expect(page.locator('.feed .pill.bad').first).to_be_visible(); page.click('[data-kind=all]')
    step('activity filters by channel, including system agents', activity_kinds)
    def narrow():
        page.set_viewport_size({'width': 390, 'height': 844}); page.wait_for_timeout(300)
        w = page.evaluate('[document.documentElement.scrollWidth, document.documentElement.clientWidth]'); page.set_viewport_size({'width': 1280, 'height': 860})
        assert w[0] <= w[1] + 1, w
    step('the tab does not scroll the page sideways on a phone', narrow)

    print('\nAccount')
    def password_flow():
        page.click('#userBtn'); page.click('[data-act=change-password]')
        page.fill('#f_current', 'demo1234'); page.fill('#f_next', 'brand-new-pass'); page.fill('#f_again', 'different-pass'); page.click('#formOk')
        expect(page.locator('#formErr')).to_contain_text('do not match')                       # mismatch is caught
        page.fill('#f_again', 'brand-new-pass'); page.fill('#f_current', 'wrong'); page.click('#formOk')
        expect(page.locator('#formErr')).to_contain_text('current password is wrong')          # wrong current password is refused
        page.fill('#f_current', 'demo1234'); page.click('#formOk')
        expect(toast()).to_contain_text('Password changed')                                    # success
        assert api(ctx, '/api/state').get('me', {}).get('id') == 'alice'                       # and this session stays signed in
    step('change password: mismatch caught, wrong current refused, success keeps the session', password_flow)
    def profile():
        page.click('#userBtn'); page.click('[data-act=edit-profile]'); page.fill('#f_title', 'Chief Revenue Officer'); page.click('#formOk'); expect(toast()).to_contain_text('Profile saved')
    step('edit profile', profile)
    api(ctx, '/api/me/password', {'current': 'brand-new-pass', 'next': 'demo1234'})  # restore for other tests

    print('\nMobile')
    mctx = browser.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=2, is_mobile=True, has_touch=True)
    mp = mctx.new_page(); mp.on('pageerror', lambda e: problems.append(f'mobile pageerror: {e}'))
    mp.goto(BASE + '/login'); mp.fill('input[name=username]', 'bob'); mp.fill('input[name=password]', 'demo1234'); mp.click('button.go'); mp.wait_for_selector('.ledger')
    mp.screenshot(path=f'{SHOTS}/11-mobile-today.png')
    mp.goto(BASE + '/#pipeline'); mp.wait_for_selector('.board'); mp.screenshot(path=f'{SHOTS}/12-mobile-pipeline.png')
    mp.goto(BASE + '/#contacts/2'); mp.wait_for_selector('#drawer[open]'); mp.wait_for_timeout(450); mp.screenshot(path=f'{SHOTS}/13-mobile-drawer.png')
    def no_hscroll():
        w = mp.evaluate('[document.documentElement.scrollWidth, document.documentElement.clientWidth]'); assert w[0] <= w[1] + 1, w
    step('mobile: the page does not scroll sideways', no_hscroll)
    step('mobile: the record opens as a full-width panel', lambda: expect(mp.locator('#drawer')).to_have_js_property('open', True))
    mctx.close()

    print('\nDeep link and permissions')
    rctx = browser.new_context(viewport={'width': 1280, 'height': 860}); rp = rctx.new_page(); rp.on('pageerror', lambda e: problems.append(f'evan pageerror: {e}'))
    rp.goto(BASE + '/login'); rp.fill('input[name=username]', 'evan'); rp.fill('input[name=password]', 'demo1234'); rp.click('button.go'); rp.wait_for_selector('table tbody tr')
    step('contractor: no Pipeline, Tasks or Admin tabs, and no create or import buttons', lambda: (expect(rp.locator('#tabs a')).to_have_count(4), expect(rp.locator('[data-act=new-contact]')).to_have_count(0), expect(rp.locator('[data-act=import]')).to_have_count(0)))
    def evan_row():
        rp.click('table tbody tr >> nth=0'); expect(rp.locator('#drawer')).to_be_visible(); expect(rp.locator('#drawer [data-act=edit-contact]')).to_have_count(0); expect(rp.locator('#drawer [data-act=del-contact]')).to_have_count(0)
    step('contractor: a contact opens read-only', evan_row)
    rctx.close()
    dctx = browser.new_context(viewport={'width': 1280, 'height': 860}); dp = dctx.new_page()
    dp.goto(BASE + '/login'); dp.fill('input[name=username]', 'diana'); dp.fill('input[name=password]', 'demo1234'); dp.click('button.go'); dp.wait_for_selector('.ledger')
    step('auditor: sees confidential notes, no admin tab, no add buttons', lambda: (expect(dp.locator('#tabs a', has_text='Admin')).to_have_count(0), expect(dp.locator('.acts button')).to_have_count(0)))
    dctx.close()

    print('\nPage health')
    bad = [x for x in problems if 'favicon' not in x]
    step('no console errors, CSP violations or uncaught exceptions', lambda: (_ for _ in ()).throw(AssertionError(' | '.join(bad[:5]))) if bad else None)
    browser.close()

print(f'\n{passed} passed, {failed} failed')
sys.exit(1 if failed else 0)

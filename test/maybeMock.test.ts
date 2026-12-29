/*
 * Copyright 2026, Salesforce, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
import { expect } from 'chai';
import { MockTestOrgData, TestContext } from '@salesforce/core/testSetup';
import { Connection } from '@salesforce/core';
import { MaybeMock } from '../src/maybe-mock';

describe('MaybeMock (real requests)', () => {
  const $$ = new TestContext();
  let connection: Connection;

  beforeEach(async () => {
    delete process.env.SF_MOCK_DIR;
    connection = await new MockTestOrgData().getConnection();
    $$.SANDBOXES.CONNECTION.restore();
  });

  it('uses requestGet for a GET without headers', async () => {
    const requestGet = $$.SANDBOX.stub(connection, 'requestGet').resolves({ ok: true });
    const request = $$.SANDBOX.stub(connection, 'request');
    expect(await new MaybeMock(connection).request('GET', '/x')).to.deep.equal({ ok: true });
    expect(requestGet.firstCall.args).to.deep.equal(['/x', { retry: { maxRetries: 3 } }]);
    expect(request.called).to.equal(false);
  });

  it('sends the headers of a GET', async () => {
    const request = $$.SANDBOX.stub(connection, 'request').resolves({ ok: true });
    const headers = { 'X-Chatter-Entity-Encoding': 'false' };
    expect(await new MaybeMock(connection).request('GET', '/x', undefined, headers)).to.deep.equal({ ok: true });
    expect(request.firstCall.args).to.deep.equal([{ method: 'GET', url: '/x', headers }, { retry: { maxRetries: 3 } }]);
  });

  it('sends a PATCH with a JSON body and headers', async () => {
    const request = $$.SANDBOX.stub(connection, 'request').resolves({ ok: true });
    const headers = { 'X-Chatter-Entity-Encoding': 'false' };
    await new MaybeMock(connection).request('PATCH', '/x', { changes: [] }, headers);
    expect(request.firstCall.args).to.deep.equal([
      { method: 'PATCH', url: '/x', headers, body: '{"changes":[]}' },
      { retry: { maxRetries: 3 } },
    ]);
  });

  it('rejects a PATCH without a body', async () => {
    try {
      await new MaybeMock(connection).request('PATCH', '/x', null);
      expect.fail('expected the call to throw');
    } catch (e) {
      expect((e as Error).message).to.equal('PATCH requests must include a body');
    }
  });
});

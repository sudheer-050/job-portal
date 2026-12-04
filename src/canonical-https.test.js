'use strict';
const assert = require('node:assert/strict');
const redirect = require('./canonical-https');
const cases = [['myhai.org','http',true],['sudheerkumargandiboyana.com','http',true],['sudheerkumargandiboyana.com','https',false],['myhai.org','https',false],['localhost','http',false],['attacker.example','http',false],['myhai.org',undefined,false]];
for (const [hostname, protocol, expected] of cases) {
  let didRedirect=false,continued=false;
  redirect({hostname,originalUrl:'/jobs/?query=engineer',get:()=>protocol},{redirect(status,url){didRedirect=true;assert.equal(status,308);assert.equal(url,'https://'+hostname+'/jobs/?query=engineer');}},()=>{continued=true;});
  assert.equal(didRedirect,expected);assert.equal(continued,!expected);
}
console.log(cases.length + ' HTTPS redirect checks passed');

import {AuthForm} from '../../src/components/shell/AuthForm';
import {passwordAuthEnabled,googleAuthEnabled} from '../../src/server/auth/config';
export type AuthSearch = Promise<Record<string,string|string[]|undefined>>;
export async function AuthPage({mode,searchParams}:{mode:import('../../src/components/shell/AuthForm').AuthMode;searchParams:AuthSearch}){
  const query=await searchParams;
  return <AuthForm mode={mode} passwordEnabled={passwordAuthEnabled()} googleEnabled={googleAuthEnabled()} returnTo={typeof query.returnTo==='string'?query.returnTo:undefined} reason={typeof query.reason==='string'?query.reason:undefined}/>;
}

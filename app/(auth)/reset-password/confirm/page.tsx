import {AuthPage,type AuthSearch} from '../../AuthPage';
export const dynamic='force-dynamic';
export const metadata={title:'Choose a new password',robots:{index:false,follow:false}};
export default function Page({searchParams}:{searchParams:AuthSearch}){return <AuthPage mode="reset-confirm" searchParams={searchParams}/>;}
